# 0051. Provider-user mapping replaces account linking

- Status: Accepted
- Date: 2026-12-08
- Amended by [0054](0054-managed-provider-webhooks.md) (`TRELLO_API_KEY` and `TRELLO_API_SECRET` are removed; each Trello connection holds its own key, token and secret)
- Source: [Provider-user mapping design](../superpowers/specs/2026-12-08-provider-user-mapping-design.md); [plan](../superpowers/plans/2026-12-08-provider-user-mapping.md); issue #440
- Amends: [0034](0034-bot-trigger-owner-from-linked-issue.md) (owner and commit author rules), [0045](0045-provider-plugin-sdk-and-independent-plugin-packages.md) (IdentityPart becomes DirectoryPart, contract 2.0.0), [0047](0047-sign-in-separate-from-linked-accounts-and-connections.md) (linked accounts and the `linked_accounts` exception)

## Context

A comment on a ticket starts a run only when its author is a known Agent Desk user. Until now each person proved who they were by linking a provider account on their Profile (OAuth at GitLab, Jira, Trello). That needed an OAuth application per provider on every deployment, only worked for people who bothered to link, and made a provider login the thing an attacker could try to claim.

## Decision

- **An admin maps provider users.** A new org table `provider_user_mappings` says "this provider user id on this connection is this Agent Desk user". Rows are created and deleted by people with `connection-user-mapping:create` and `connection-user-mapping:delete` (read: `connection-user-mapping:read`), through the "Provider users" page of a connection. The key is the stable provider user id; the login is a display label. A mapping is for an org member only.
- **A plugin lists and looks up users.** The plugin SDK part `IdentityPart` (an OAuth link flow) is replaced by `DirectoryPart { listUsers, lookupUser }`, and `ProviderUser = { providerUserId, login, displayName }`. The manifest `offers.identity` becomes `offers.directory`. Removing a part is a major change, so `CONTRACT_VERSION` goes from 1.0.0 to 2.0.0 ([0045](0045-provider-plugin-sdk-and-independent-plugin-packages.md)). A plugin omits `TicketEvent.authorId` for deleted users, bots and app accounts, so they cannot be mapped.
- **Intake resolves the owner from the mapping.** A human author is looked up by `(connection of the event side, authorId)`. No `authorId` or no mapping gives `ignored_owner_unlinked`; an owner without `run:create` gives `ignored_owner_not_permitted` (outcome names unchanged). Everything fails closed.
- **Account linking is removed.** The Profile "Linked accounts" section, `/api/me/linked-accounts/*`, the provider OAuth connect and `POST connections.complete`, the `linked_accounts` table, and the env vars `GITLAB_CLIENT_ID/SECRET` and `JIRA_CLIENT_ID/SECRET` go. `TRELLO_API_KEY` and `TRELLO_API_SECRET` stay (webhooks). `GITHUB_CLIENT_ID/SECRET` stay: they serve Sign in with GitHub and the GitHub App connect callback, which exchanges its install code with them. Connections made through OAuth are deleted by migration 0063 and an admin connects them again with a token. Sign-in methods (GitHub, OIDC) are unchanged.
- **Commit author follows the run owner only.** For every run: the owner's mapping on the run's code connection (the oldest if there are several), else the owner's Agent Desk name and email, else the bot. The trigger comment's author never chooses it.

## Amends 0034

Amends 0034: a comment by the desk's own bot (matched by login against the configured bot login, before any mapping lookup) still starts a follow-up run owned by the origin run's owner, and that owner's `run:create` is rechecked. The unmappable-author refusal applies to human and foreign-bot authors. Commit authorship follows the run owner only: mapped provider identity on the code connection (oldest if several), then the owner's Agent Desk name and email, then the bot; the trigger comment's author never chooses it.

The residual limits of 0034 stay: the bot is matched by login, the origin is found by time and link heuristics, and a finished origin run with no issue link gives no follow-up.

## Consequences

- No OAuth application is needed to start runs from comments; an operator sets none of the removed variables. The setup step is "map provider users" for each connection.
- Access is changed in `packages/contracts/src/access.ts`, the 0062 role migration and the role-matrix test; nothing is granted ad hoc in a handler.
- A person who was linked before is not mapped automatically (no backfill). Until an admin maps them, their comments are ignored.
- **Privacy.** The owner's Agent Desk email appears in commits when no mapping exists on the code connection (the fallback in the commit-author rule). Sign-in emails are verified ([0047](0047-sign-in-separate-from-linked-accounts-and-connections.md)). An org that does not want its members' emails in commits must map them, or accept the bot as author for people with no name.
- A stale login label is accepted: the provider user id is the identity.
- Mapping rows hold provider user ids and labels only. No secret is stored. Directory calls use the connection credential through the host and never log it.
