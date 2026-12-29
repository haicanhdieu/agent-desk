# 0103. Identity, sign-in and orgs

- Status: Accepted
- Last verified: the login plugin setup guide bullet on 2026-12-29 against 0b53578c; 2026-12-16 against ecca6daf
- Replaces: ADR-0008, ADR-0035, ADR-0037 (platform admins), ADR-0038 (suspended orgs), ADR-0047 (sign-in side), ADR-0031 (sign-up and invitations), ADR-0051 (sign-in side), ADR-0006 (orgs)

## Scope

Who a person is and which org a request acts on: better-auth, the sign-in methods and first-run setup, the sign-up gate and invitations, the active org and the per-request org check, platform admins, suspended orgs, and the owner rules. Permissions, roles and the guard order are in [0104](0104-access-control-rbac.md). Tables and RLS are in [0102](0102-tenancy-and-data-access.md). Provider connections and provider-user mapping are in [0105](0105-provider-plugins-and-connections.md).

## Decision

### better-auth at `/auth`

- better-auth runs inside `apps/api` at `/auth`, with first-party session cookies on the app's origin and every generated id a uuid. `apps/api/src/auth/auth.ts`
- `/auth` is deny by default: only the paths in `ALLOWED_AUTH_PATHS` reach better-auth (`/get-session`, `/sign-in/social`, `/callback/*`, `/sign-out`, `/organization/list`, `/organization/set-active`, `/ok`, `/error`, `/link-social`, `/unlink-account`, `/list-accounts`). The path is lowercased, slashes collapsed, dot segments resolved and the trailing slash removed before the check; anything else is 404. A new better-auth route MUST stay unreachable until it is listed. `apps/api/src/auth/allowed-paths.ts`, `apps/api/src/auth/auth.controller.ts`
- `DISABLED_PATHS` also turns off email sign-in and sign-up and every organization write route of the plugin (create, update, delete, invite, accept, reject, leave, member changes). `apps/api/src/auth/auth.ts`
- Dev login (`GET /auth/dev-login`) is its own controller, answers 404 unless `AUTH_DEV_LOGIN` is on and `NODE_ENV` is not production, and calls `auth.api` directly. Production config refuses `AUTH_DEV_LOGIN`. `apps/api/src/auth/dev-login.controller.ts`, `packages/core/src/config.ts`

### Sign-in methods

- Sign-in methods are rows of `platform_login_methods` (platform-wide, no org, no RLS): plugin id, slug, name, non-secret config, enabled. There is no env setting for them. A method's client secret is only in the SecretStore as `platform-login-<id>` (key `clientSecret`), never in Postgres. `packages/db/migrations/0073_platform_login_methods.sql`, `apps/api/src/login-methods/login-methods.service.ts`, `apps/api/src/auth/auth-facade.ts`
- A login plugin is one of `github`, `gitlab`, `google`, `keycloak` and `oidc`, each its own package `plugins/{github,gitlab,google,keycloak,oidc}-login` (contract in [0105](0105-provider-plugins-and-connections.md)); login plugins have no availability switch ([0114](0114-plugin-availability.md)). The email checks below apply to every method, whichever plugin it uses. The slug is the plugin id or the plugin id plus `-suffix` (so one plugin cannot take another's slug), 2 to 32 characters of `[a-z0-9-]` starting with a letter, unique, and the name is unique ignoring case. Each enabled, usable method becomes one better-auth generic OAuth entry whose profile comes from the plugin. `packages/core/src/login/resolve.ts`, `apps/api/src/auth/auth.ts`
- An enabled row that cannot be used (unknown plugin, invalid config, missing secret) is left out and logged by slug and reason only. A disabled row is never offered. `packages/core/src/login/resolve.ts`
- The redirect URI to register at the identity provider is `<PUBLIC_ORIGIN>/auth/callback/<slug>`, the better-auth `callback/:id` route that `/callback/*` in the allow-list reaches. `apps/api/src/auth/allowed-paths.ts`
- Platform admins manage methods through `/api/platform/login-plugins` and `/api/platform/login-methods` (list, create, update, delete): `platform-setting:read` to read, `platform-setting:update` to write. A write is one transaction under the `platform_login_methods` advisory lock and writes a `platform_audit_log` row per change (`login_method.created`, `.updated`, `.enabled`, `.disabled`, `.deleted`) whose payload holds field keys only, never a value. A secret is write-only: reads show only which keys are set. `packages/contracts/src/route-access.ts`, `apps/api/src/login-methods/login-methods.service.ts`
- A login plugin's manifest may carry `guide`, its setup guide in Markdown (at most 40,000 characters). Both plugin lists (`/api/platform/login-plugins` and the first-run `/api/login-setup/login-plugins`) return it with `<PUBLIC_ORIGIN>` filled by the server; the web fills `<slug>` with the typed slug, or the plugin id while it is empty, and shows it from the method form. `packages/plugin-sdk/src/login.ts`, `apps/api/src/login-methods/login-methods.service.ts`, `apps/web/src/components/LoginMethodDialog.tsx`
- **Last-method guard:** disabling or deleting the last enabled method is 409, unless dev login is on (`AUTH_DEV_LOGIN` and not production), so a local stack cannot lock itself out. `apps/api/src/login-methods/login-methods.service.ts`
- The api serves sign-in from an `AuthFacade` that rebuilds the better-auth instance from the enabled methods. A write on this replica applies on its next request; other replicas notice within 5 seconds by comparing `count(*)` and `max(updated_at)` of the table. A failed rebuild keeps the last good instance and is retried no sooner than 5 seconds later. Cookies and in-flight OAuth state stay valid across a rebuild. `apps/api/src/auth/auth-facade.ts`
- An OIDC profile is refused when the email is not verified (`LOGIN_EMAIL_NOT_VERIFIED`), missing (`LOGIN_EMAIL_MISSING`), or already owned by a user who never signed in with that provider account (`EMAIL_ALREADY_USED`), except for that same user's explicit link. This holds for every method, not only the OIDC plugin. The refusal redirects to the error page with `?error=<code>`. `apps/api/src/auth/identity-provider-source.ts`
- The provider's access, refresh and id tokens are discarded at sign-in: the account create and update hooks null them, so the `account` table never holds one. `apps/api/src/auth/auth.ts`
- Account linking is explicit only: `accountLinking: { enabled: true, disableImplicitLinking: true }`. Sign-in never attaches a method to an existing user by email match; the Profile links one with `/link-social`. `apps/api/src/auth/auth.ts`
- `GET /api/auth-methods` is public and returns `{ setupRequired, methods: [{ id, name, pluginId, logo }] }` (`id` is the slug), never a config or secret value. `setupRequired` is true only while the table has no row at all. `apps/api/src/auth/auth-methods.controller.ts`, `packages/contracts/src/schemas/auth-methods.ts`

### First-run login setup

- A deploy with no login method row has no way to sign in. At every API boot, and again after a method is removed (with dev login on the last one can go, which reopens setup), under the table's advisory lock: no row and no stored code makes a setup code (32 random bytes, hex) in the SecretStore as `platform-login-setup-code` (key `value`); no row and a stored code keeps it; a row deletes a stale code. The code is never logged. The operator reads it from the secret store ([runbook](../runbooks/platform-setup.md)). `apps/api/src/login-methods/setup-code.ts`, `apps/api/src/bootstrap.ts`
- `GET /api/login-setup/login-plugins` and `POST /api/login-setup/login-methods` are `public` routes with no session; the `x-setup-code` header is the only guard. Order: 404 when any method row exists, 403 for a missing or wrong code (compared in constant time, no hint), then body validation (422). The create runs under the advisory lock, re-checks for a row (404), writes the first method with audit source `first-run-setup` and no actor, deletes the code and rebuilds sign-in. The code works once. `apps/api/src/login-methods/login-setup.controller.ts`, `packages/contracts/src/route-access.ts`
- The first person to sign in must still have a `platform_admins` entry or an invitation (next section); setup creates no user. `apps/api/src/auth/auth.ts`

### Sign-up and invitations

- Sign-up is invitation only. A user row is created only for a verified email that has a pending, unexpired invitation or a `platform_admins` entry; anything else, including a failed lookup, is refused with `NO_INVITATION_CODE` and no row. `apps/api/src/auth/auth.ts`
- Signing in never joins an org. The invitee accepts or declines explicitly (`/api/me/invitations/...`), and only an invitation addressed to their verified email is found. Accepting creates the `member` row and the role assignments in one `withOrg` transaction. `apps/api/src/invitations/my-invitations.service.ts`, `apps/api/src/auth/accept-invitations.ts`
- An invitation expires 2 days (`INVITATION_EXPIRY_SECONDS` = 172800) after it is created or resent. A resend revives a pending or expired one; `accepted`, `declined` and `revoked` are final. `packages/contracts/src/schemas/access.ts`, `apps/api/src/invitations/invitations.service.ts`

### Orgs and the active org

- There are no self-service or personal orgs: `allowUserToCreateOrganization` is false and `/organization/create` is disabled. Only the platform route `createOrg` creates an org, in one transaction with the built-in roles copied from the templates and both audit rows. A new org has no members; its first owner joins through an invitation. `apps/api/src/orgs/orgs.service.ts`, `packages/core/src/access/copy-role-templates.ts`
- The org id is a uuid and is the better-auth organization id. Name and slug change through `org:update` (or the platform route); a taken slug is 409 on the unique index. `apps/api/src/orgs/orgs.service.ts`
- A new session starts in the user's oldest membership, or in no org (a platform admin with no org, a user not yet granted). `apps/api/src/auth/auth.ts`
- A `before` hook on `/organization/set-active` refuses a non-member before better-auth runs, so a refused switch leaves the session's active org as it was. `apps/api/src/auth/auth.ts`

### The per-request org check

- The web names the org it shows on every request: header `x-org-id`, or query param `orgId` for SSE and terminal URLs. The header wins. `packages/contracts/src/org-context.ts`, `apps/api/src/common/org-mismatch.ts`
- A named org that is not the session's active org, or any named org when there is none, is 409 with problem type `org-mismatch`, before membership, lookup or body validation, and with no side effect. No header means the session org. The `user` and `platform` route kinds ignore it; the dev routes get the same check as tenant routes. `apps/api/src/auth/session.guard.ts`
- The terminal closes 4412 on a mismatch at connect. Its org is fixed at connect, and the timed reauth checks session, membership and `terminal:attach` in that org, never the session's current one. `apps/api/src/terminal/terminal.gateway.ts`

### Platform admins

- A platform admin is a user whose verified session email equals a row of `platform_admins` (unique lowercase email). It is checked on every request, so deleting the row revokes the next call. `apps/api/src/access/platform-admin.ts`
- Grants and revokes go through platform routes and write `platform_audit_log`. A revoke is 409 when no working admin (an entry whose email belongs to a verified user) other than the target would remain. `apps/api/src/platform-admins/platform-admins.service.ts`
- The first admin is seeded by hand with one SQL insert from the runbook, which is also the recovery path. At every API boot, after the connection ownership migration, each platform admin with no audit row gets a `platform_admin.granted` row (no actor, payload `source: boot-seed`), so a hand-seeded admin is audited after the next API start. `apps/api/src/bootstrap.ts`, `apps/api/src/platform/platform-admin-audit-seed.ts` The local stack seeds `admin@dev.local` only when `AUTH_DEV_LOGIN` is on and the database host is loopback. `docs/runbooks/platform-setup.md`, `apps/api/src/seed-dev-admin.ts`
- Being a platform admin grants nothing on tenant routes. A platform admin who is not a member of an org never opens that org's pages; they act through `/api/platform/*`. `apps/api/src/access/check-access.ts`, `apps/api/test/authz.int.test.ts`

### Suspended orgs

- `organization.status` is `active` or `suspended`, with `suspended_at`. Only the platform routes `suspendOrg` and `reactivateOrg` change it; better-auth exposes `status` read-only and never `suspended_at`. The reason is kept only in the platform audit payload. `apps/api/src/orgs/orgs.service.ts`, `apps/api/src/auth/auth.ts`
- A suspended org is refused at four places: the tenant guard (a member of any role gets 403 `org-suspended`, "This organization is suspended."; a non-member gets the plain 403 and never learns the status), the install callback service, intake (a verified delivery is recorded `ignored_org_suspended`), and the first start of a run (non-retryable `OrgSuspended`). `apps/api/src/access/check-access.ts`, `apps/api/src/connections/connections.service.ts`, `packages/core/src/intake/process-ticket-event.ts`, `apps/worker/src/activities/run.activities.impl.ts`
- A live run of a suspended org is stopped as a cancel when its next workspace-token refresh finds the org suspended (non-retryable `OrgSuspended`), and `postComment` posts nothing for a suspended org. `apps/worker/src/activities/run.activities.impl.ts`, `apps/worker/src/workflows/run.workflow.ts`
- A resume of a suspended org's run is still allowed: only the first start is refused. This exemption is under human review. `apps/worker/src/activities/run.activities.impl.ts`
- Still allowed in a suspended org: platform routes, `user` routes (own invitations, `GET /api/me/platform`), and the better-auth session, org list and set-active routes, so a member can switch away and an invitee can accept. `apps/api/src/auth/session.guard.ts`

### Owner rules

- A member who demotes or removes the org's last org-scope `owner` gets 409 "The organization needs at least one owner". Owner rows are locked in id order first, so two concurrent changes cannot both pass. `apps/api/src/members/owner-lock.ts`, `apps/api/src/members/members.service.ts`, `apps/api/src/assignments/assignments.service.ts`
- `members.updateRole`, `members.remove` and `projectMembers.remove` answer 403 for the caller's own user id. `apps/api/src/members/members.service.ts`, `apps/api/src/assignments/project-members.service.ts`
- `assignments.revoke` applies the last-owner rule to a member only: a platform admin may remove the org's last owner assignment on the platform routes (the org then has no owner), and a member who revokes their own assignment gets 403. `apps/api/src/assignments/assignments.service.ts`

## Why

- better-auth in process means nothing extra to deploy, and its organization plugin gives the session's active org. Its own org and invitation routes are disabled because they would bypass the RBAC of [0104](0104-access-control-rbac.md).
- An allow-list means a better-auth upgrade cannot quietly expose a new route.
- The org header check stops a second tab's org switch from redirecting the first tab's writes.
- Platform admins live in a table so the role changes without a restart and every change is audited.
- Rejected: an env list of platform admin emails; changing the session org from the request; putting the org in every API path.

## Consequences and known gaps

- `apps/api/src/auth/slug.ts` and `apps/api/src/auth/unique-slug.ts` are dead code from the removed personal orgs. Only their own tests import them.
- An invitee can accept an invitation into a suspended org.
- A deploy with no `platform_admins` row has no platform admin until the operator runs the seed.
- `org:delete` is a permission with no route: orgs cannot be deleted.
- Deleting a login method leaves the `account` rows people signed in with (their `provider_id` is the slug). A new method with the same slug matches them again. `apps/api/src/login-methods/login-methods.service.ts`
- A PATCH may change `issuer` or `baseUrl` of a method and keeps its slug, so accounts keyed on (slug, subject) then match whatever the new identity server calls the same subject. Point a slug at another identity server only when its subjects are the same ones; otherwise create a new method with a new slug. `apps/api/src/login-methods/login-methods.service.ts`
- The guard on the last enabled method does not hold while dev login is on, and a method that is enabled but unusable (missing secret, invalid config) still counts as enabled, so the sign-in page can end up with no method. The recovery SQL is in the runbook.

## Related

- [0102](0102-tenancy-and-data-access.md), [0104](0104-access-control-rbac.md), [0105](0105-provider-plugins-and-connections.md), [0106](0106-ticket-intake-and-triggers.md), [0110](0110-live-view-terminal-sse-transcript.md)
- Issues #192 (platform dashboard, suspension), #215 (platform admins), #400 (OIDC sign-in), #440 (provider-user mapping), #503 (login provider plugins)
