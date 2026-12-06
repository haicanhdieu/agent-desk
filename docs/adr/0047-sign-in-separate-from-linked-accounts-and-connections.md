# 0047. Sign-in is separate from linked accounts and connections

- Status: Accepted
- Date: 2026-12-05
- Source: [Multi-provider projects design](../superpowers/specs/2026-12-04-multi-provider-projects-design.md); [plan](../superpowers/plans/2026-12-04-multi-provider-projects.md) Task 39; issue #400
- Amends: [0008](0008-better-auth-in-process.md) (sign-in providers)

## Context

Sign-in used GitHub only. Operators now need to offer their own OIDC identity provider (Okta, Keycloak, Entra), and people need to prove who they are on other providers (GitLab, Jira) without that proof becoming a way in. Three things were being mixed up: how a person signs in, which provider accounts a person has linked, and which connection a project uses to talk to a provider.

## Decision

- **Three separate concepts.** A sign-in method proves the person to Agent Desk. A linked account says "this provider login is this person" so a comment or a commit is attributed to the right user. A connection is an org's credential for a provider. Linking an account never adds a way to sign in, and signing in never creates a link or a connection.
- **OIDC sign-in is operator configuration.** `AUTH_OIDC_PROVIDERS` is a JSON array of `{ id, name, issuer, clientId, clientSecretName }`. The issuer must be `https`. The client secret is read by name from the SecretStore (key `value`) and never stored in Postgres, logs or events. A provider whose secret is missing is not offered. The list is read at boot. Each provider becomes one better-auth generic OAuth entry with discovery and PKCE; GitHub stays the built-in social provider.
- **Verified email only.** A profile whose `email_verified` is not `true` is refused with `OIDC_EMAIL_NOT_VERIFIED` and no user row is written. A profile with no email at all is refused with `OIDC_EMAIL_MISSING` (the sign-in page shows the generic "Sign-in failed" with the request id, as for `OIDC_EMAIL_NOT_VERIFIED`).
- **No sign-in by email match.** `account.accountLinking` is `{ enabled: true, disableImplicitLinking: true }`. `enabled: true` is needed because better-auth refuses every explicit link (`linkSocial`) while it is `false`; `disableImplicitLinking: true` keeps the sign-in callback from attaching a provider account to a user by email match (better-auth 1.7.22, `oauth2/link-account.mjs` lines 68 and 170; `api/routes/account.mjs` line 212). An OIDC sign-in whose email already belongs to a user who never signed in with that provider account is refused with `EMAIL_ALREADY_USED` and no second user. The sign-up gate of [0031](0031-scoped-rbac-roles-assignments.md) still applies: a new user needs an invitation or a platform-admin entry.
- **The last sign-in method stays.** Removing the last account is better-auth's own `FAILED_TO_UNLINK_LAST_ACCOUNT` (400).
- **Public method list.** `GET /api/auth-methods` answers `{ github, oidc: [{ id, name }] }` without a session, so the sign-in page can draw its buttons. It is one exact public path (no prefix, no wildcard) and returns ids and display names only.
- **Allow-list.** better-auth 1.7.22 serves generic OAuth (OIDC) providers through its core routes: sign-in is `POST /sign-in/social` with the provider id, the return is `/callback/:id`, linking is `/link-social`. It has no `/sign-in/oauth2`, `/oauth2/link` or `/oauth2/callback` routes, so none is allow-listed. A provider whose discovery failed at boot is retried by better-auth on the first request that names it. A refusal of the OIDC profile gate (`EMAIL_ALREADY_USED`, `OIDC_EMAIL_NOT_VERIFIED`, `OIDC_EMAIL_MISSING`) is turned into a redirect to the request's `errorCallbackURL` with `?error=<code>`, because better-auth does not catch it. `/link-social`, `/unlink-account` and `/list-accounts` join the `/auth` allow-list of [0035](0035-per-request-org-check-and-auth-allow-list.md); all three need a session and act on the caller's own accounts only (`/list-accounts` returns the caller's own better-auth accounts, never another person's).

- **Linked-account links are single-use and bound to a browser.** The link state is signed (HMAC with a purpose tag) and carries a nonce that the start also sets as an HttpOnly, SameSite=Lax cookie scoped to `/api/me/linked-accounts`. The callback needs the state to be ours, unexpired, for the signed-in user and the provider, and its nonce to match the cookie, which it clears. A replayed or leaked state therefore adds no row. `linked_accounts` has no `org_id` and no RLS (see [database.md](../conventions/database.md) §2); the app role gets SELECT, INSERT and DELETE only.
- **Stored provider tokens (accepted).** better-auth keeps the OIDC access, refresh and id tokens in its own `account` table, like the GitHub tokens it already stores there (0008). Agent Desk does not read them, the `linked_accounts` table stores only the external id and login, and the redaction and never-in-logs rules apply. Accepted because better-auth needs them for its own linking and unlinking; revisit if a provider's tokens must not rest in Postgres.
- **Stale login (accepted).** The `login` of a backfilled row is the handle at first sign-in and the one shown at link time; it is not refreshed. The external id is the identity, the login is a label.

## Consequences

- An operator adds a sign-in method by config and a secret, with no code change.
- A person with a verified email at the identity provider who already has an Agent Desk user under that email must sign in the way they did before, then add the method from the Profile; the page shows `EMAIL_ALREADY_USED` until then.
- Better-auth's explicit link call (`linkSocial`, for GitHub and OIDC providers alike) works for a signed-in person, because linking is enabled; the Profile's "Add sign-in method" uses it. Sign-in itself still never links. The OIDC profile gate (`EMAIL_ALREADY_USED`) runs on the link callback too, so it must let a link by the owner of the email through.
