<!-- dev-plan: kind=spec id=login-provider-plugins rev=3 hash=979ff1cb4e74 source=issue#503 -->
# Login provider plugins design

Status: draft. Sensitive paths: auth (sign-in, better-auth facade, public first-run setup routes), secrets/tokens (client secrets, setup code), migrations (new `platform_login_methods` table).
Source: issue #503

## Summary

Sign-in methods are fixed today: GitHub from `GITHUB_CLIENT_*` env, other providers from `AUTH_OIDC_PROVIDERS` env, both read once at boot. This change makes each login provider (GitHub, GitLab, Google, Keycloak, generic OIDC) an isolated plugin that a platform admin adds, configures, enables and removes in the app, with no redeploy. The login page shows one button per enabled method and is redesigned to match the current app. GitHub moves into a plugin and both env settings are retired, with no import. A fresh install with no method is set up through a first-run screen guarded by a one-time setup code.

## Business rules

Confirmed by the human at planning time.

### Goal

A platform admin can add, configure, enable, disable and remove sign-in methods in the app, no redeploy; people see all enabled methods as buttons on the login page. On a fresh install an operator creates the first method through a first-run setup that needs a one-time setup code.

### Actors

| Actor                                     | May do                                                                                                                                  |
| ----------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------- |
| Platform admin                            | Open Login methods page; list, add, edit, enable, disable, remove methods.                                                              |
| Operator (anyone holding the setup code)  | While no method row exists: open first-run setup on the login page, enter the code, pick a plugin and create the first method.          |
| Person not signed in                      | See the login page and the buttons of enabled methods and sign in; sees the setup entry only while no method row exists.                |
| Other signed-in user (org owner/admin/member) | Never sees the Login methods page or its API (403).                                                                                 |

### Rules

Surface: UI (the change reaches people through the login page and the Platform Admin page; the API serves both).

| Id    | Category          | Rule                                                                                                                                                                                                         |
| ----- | ----------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| BR-1  | permission        | When a platform admin opens Platform Admin, they see a "Login methods" entry → it opens the page.                                                                                                            |
| BR-2  | permission        | When a user who is not a platform admin opens the Login methods page URL or calls its API, they get access denied (403) and see no method or setting. First-run setup is not that page: it is public but needs the setup code (BR-30). |
| BR-3  | empty-state       | When no method was added, the admin sees an empty state with an "Add login method" action.                                                                                                                  |
| BR-4  | display           | When methods exist, the admin sees a list with name, plugin kind, enabled/disabled status.                                                                                                                   |
| BR-5  | display           | When the admin chooses Add, they see the available login plugins (GitHub, GitLab, Google, Keycloak, OIDC) to select.                                                                                         |
| BR-6  | display           | When the admin selects a plugin, a dialog shows that plugin's required fields (client id, secret, issuer etc.) and setup guidance including the callback URL to register.                                    |
| BR-7  | validation        | When the admin submits with a required field empty or invalid, the dialog names the field and nothing is saved.                                                                                              |
| BR-8  | persistence       | When the admin saves a valid method, it appears in the list as enabled, and after reload still does; secrets are never shown again.                                                                          |
| BR-9  | persistence       | When the admin edits a method and leaves the secret blank, the method keeps working with the old secret; a new value replaces it.                                                                            |
| BR-10 | state             | When the admin disables a method, it shows disabled in the list and its button disappears from the login page; enabling brings it back.                                                                      |
| BR-11 | state             | When the admin removes a method after confirming, it leaves the list and the login page.                                                                                                                     |
| BR-12 | state             | When the admin disables or removes the last enabled method, they are refused with a message and the method stays (refusal applies while dev login is off, see Limits and validation).                        |
| BR-13 | validation        | When the admin adds a method whose name is taken, the dialog shows a conflict error.                                                                                                                         |
| BR-14 | display           | When a person opens the login page, they see one button per enabled method, labelled with its name, none for disabled ones.                                                                                  |
| BR-15 | empty-state       | When methods exist but none is enabled (possible only with dev login on or by SQL), the login page shows "No sign-in method is set up. Ask a platform admin." with no buttons and no setup entry.           |
| BR-16 | navigation        | When a person clicks a method button, they go to that provider, and after approval land signed in on the page they asked for (redirect kept).                                                                |
| BR-17 | error             | When provider sign-in fails or is refused (no invitation, email unverified or missing, email already used), the login page shows the same messages as today.                                                 |
| BR-18 | loading           | While the methods load, the login page shows a loading state; if loading fails, an error state with retry.                                                                                                   |
| BR-19 | persistence       | When an admin adds a method, the button appears on the login page without a restart.                                                                                                                         |
| BR-20 | compat            | When a person who signed in with GitHub before signs in with the migrated GitHub method, they reach the same account and orgs.                                                                               |
| BR-21 | compat            | After upgrade, `GITHUB_CLIENT_*` and `AUTH_OIDC_PROVIDERS` values no longer enable any sign-in; until a method is created the login page shows the first-run setup entry (BR-26).                            |
| BR-22 | display           | When the admin opens a method's setup guidance, they see steps and the exact redirect URL for that provider, drawn from the plugin.                                                                          |
| BR-23 | permission        | When a platform admin who is also an org member uses the page, nothing org-scoped changes; org members never see the page.                                                                                   |
| BR-24 | audit             | When an admin adds, edits, enables, disables or removes a method, the Platform audit page shows an entry without secret values.                                                                              |
| BR-25 | display           | The login page matches the redesigned app look (tokens, sidebar-less layout), in light/dark, responsive.                                                                                                     |
| BR-26 | conditional-display | When no method row exists, a person opening the login page sees the setup entry → it asks for the setup code, then shows plugin picker, guidance and fields.                                               |
| BR-27 | flow              | When the operator in first-run setup picks a plugin, sees guidance, enters valid fields and saves, the first method is created enabled → the login page then shows its button and the setup entry is gone.   |
| BR-28 | state             | When any method row exists (enabled or disabled), the setup entry is gone and the setup API is refused (404); only the admin page can add methods.                                                          |
| BR-29 | validation        | When first-run setup is submitted with an invalid field, the same field errors as BR-7 show and nothing is saved.                                                                                            |
| BR-30 | validation        | When the setup code is missing or wrong, the person is refused (403) with a message that the code is invalid, and nothing is saved or revealed (no plugin list, no hint).                                    |
| BR-31 | edge              | When two people submit first-run setup at once, one creates the first method and the other is refused (404) → no duplicates.                                                                                 |
| BR-32 | audit             | First-run creation writes an audit entry with no actor (source: first-run setup), no secrets.                                                                                                                |
| BR-33 | state             | When first-run setup succeeds, the setup code stops working at once (a second use is refused, 404), the first method is enabled, and the login page shows its button.                                        |
| BR-35 | lifecycle         | When the API restarts while no method row exists, the setup code is NOT replaced: the operator reads the same code again from the secret (keep-if-stored); once a row exists no code exists. |

BR-34 was dropped by the human (setup runs only with no rows, so no name or slug can already exist); its id is not reused.

### Not observable

- Plugin isolation (each plugin imports only the SDK): checked by the plugin boundary lint script; effect covered by BR-14 and BR-19.
- Secrets live in the SecretStore, not Postgres: no user can see storage; effect covered by BR-8 and BR-9.
- Runtime rebuild of the auth instance when methods change: effect covered by BR-19.
- How the setup code is generated, stored, compared (constant time) and deleted: effect covered by BR-30 and BR-33.

### States

- A login method is `enabled` or `disabled`. The admin moves it by edit or toggle; removal deletes it. Dev login is not a method and is untouched.
- Last-method guard: disabling or removing the last enabled method is refused (409) while dev login is off (same idea as the last-owner and last-working-admin rules of ADR-0103).
- First-run setup availability: open while no method row exists; closed by the first created row; reopened only by deleting every row (runbook SQL), after which the next boot generates a code. Removing the last method through the admin page is refused while dev login is off (BR-12), so the page cannot reopen setup.
- Recovery when every method breaks: runbook SQL, not setup.

### Limits and validation

- Setup fields come from the plugin manifest (ADR-0105). Client secrets are write-only, never returned; a blank secret on edit keeps the stored one (ADR-0103/0105).
- OIDC issuer is https (http only with dev login); the slug is a slug matching the ProviderId pattern and is immutable.
- Display name is required and unique. No limits beyond the field patterns and length caps set in contracts.
- Slug rule: the slug equals the plugin id or starts with `<pluginId>-`, so a new method cannot take over existing `account.provider_id` rows such as `github`.

### Edge cases

- Duplicate name or slug: 409 conflict shown in the dialog.
- Two admins editing: last save wins.
- Save with a missing or invalid required field: error naming the field, nothing saved.
- Disabled or removed method: existing sessions stay valid, only new sign-ins are affected; a person whose only linked method was removed cannot sign in via it (invitation and other methods still apply).
- Provider failure at sign-in shows the existing generic "Sign-in failed" with request id; provider error text is never shown (existing codes only).
- Setup creates only the method: signing in with it still needs a `platform_admins` row or a pending invitation for the person's verified email (ADR-0103); the setup page's lead text tells the operator this.
- Methods exist but all are disabled: only possible with dev login on or by SQL; BR-15 shows, setup stays closed.
- A method whose config is invalid or whose secret is missing is left out of the login page and sign-in, logged without values; other methods keep working.

### Tenancy and permission

- Platform scope, no org data touched. Admin routes need `platform-setting:read` (list, plugins) and `platform-setting:update` (add, edit, enable, disable, remove), level platform (ADR-0104). A non-platform-admin gets 403 and never sees secrets.
- `GET /api/auth-methods` stays public and returns only `setupRequired` plus public id, name, plugin id and logo of enabled methods.
- First-run setup routes are public but gated by the setup code.

### Lifecycle, compatibility and side effects

- Every add, edit, enable, disable and remove writes `platform_audit_log` (ADR-0103 pattern), never with secret values.
- The migrated GitHub method keeps provider id (slug) `github`, so existing accounts, links and the Profile keep working; an existing GitHub OAuth app with callback `/auth/callback/github` keeps working once the operator recreates the method with that slug.
- `GITHUB_CLIENT_*` and `AUTH_OIDC_PROVIDERS` are removed with no import. Values left set are ignored (config no longer reads them); runbooks, `.env.example` and ADR text are updated.
- Saving makes the button appear or disappear on the login page immediately, no restart. No ticket comments or notifications.
- Deleting a method leaves `account` rows; those people cannot sign in by it (documented gap).

### Out of scope

None stated.

## Architecture

Confirmed by the human at planning time.

### Overview

```mermaid
flowchart LR
    WEB["Web: sign-in, Login methods, first-run setup (apps/web)"] -->|"GET /api/auth-methods, platform + setup routes"| API["Login methods routes + auth facade (apps/api)"]
    API -->|"resolve methods, registry, slug and lockout rules"| CORE["Login registry and method resolution (packages/core)"]
    CORE -->|"LoginPackage manifest, describe, profile"| PLG["Login plugins github, gitlab, google, keycloak, oidc (plugins/*)"]
    PLG -.->|"implements"| SDK["Login contract 2.5.0 (packages/plugin-sdk)"]
    API -->|"rows"| DB[("platform_login_methods, platform_audit_log (Postgres)")]
    API -->|"client secrets, setup code"| SS[("SecretStore")]
    API -->|"genericOAuth per enabled method"| BA["better-auth instance (rebuilt on change)"]
    BA -->|"OAuth redirect and callback"| IDP["External identity providers"]
    classDef new fill:#dff,stroke:#08a
    classDef changed fill:#ffd,stroke:#a80
    class CORE,PLG,SDK,DB new
    class WEB,API,BA changed
```

Placement. Each login plugin lives in `plugins/<provider>`; `plugins/github` and `plugins/gitlab` gain a login package, and `plugins/google`, `plugins/keycloak`, `plugins/oidc` are new packages. The plugin SDK gets a login contract (`packages/plugin-sdk/src/login.ts`). Core holds the registry and method resolution (framework-free, no better-auth import). `apps/api` maps resolved methods to better-auth config and owns the routes. Web depends on contracts only. A provider package holds "its code, board and identity plugins" (architecture.md §1), so plugin ids and names are generic and provider names live only in plugins and manifest data.

Plugin contract. Additive, `CONTRACT_VERSION` 2.4.0 → 2.5.0. `LoginManifest` {id, contractVersion, displayName, logo, fields (ConnectFieldSchema reused), guidance {steps with a `{callbackUrl}` token, docsUrl, links}}; `LoginPackage` {manifest, config zod, create(deps) → LoginRuntime}. `LoginRuntime.describe(config)` returns `{discoveryUrl | {authorizationUrl, tokenUrl}, scopes, pkce}`; `LoginRuntime.profile({tokens, fetch})` returns `{subject, email|null, emailVerified, name|null, handle|null}`. A plugin never imports better-auth, the DB or the SecretStore. Per plugin: GitHub fetches `/user` and `/user/emails`, verified primary email, handle = login (today's behaviour). GitLab uses `/api/v4/user` with an optional `baseUrl` field. Google, Keycloak, OIDC use discovery plus userinfo or id-token claims; Keycloak builds the issuer from baseUrl + realm; OIDC takes issuer + name.

Host. `apps/api` turns each descriptor into one better-auth genericOAuth entry per enabled method (providerId = slug) and reuses the existing email gates (`mapOidcProfile`: unverified, missing, EMAIL_ALREADY_USED) for every plugin, GitHub included. The callback stays `/auth/callback/<slug>`. `providers/builtin.ts` gains `BUILTIN_LOGIN_PACKAGES` (still the only plugin import point). All built-in login plugins are always installable (an enabled DB row is the switch); `PROVIDER_PLUGINS` is not extended. Social built-ins of better-auth are not used: one generic path.

Auth facade. `AUTH` stays injectable but becomes a facade over the current better-auth instance. The instance is rebuilt (secrets read, genericOAuth list rebuilt) when methods change; the write path invalidates immediately and other API replicas notice through a cheap `max(updated_at), count(*)` check cached about 5 s. Pending OAuth state lives in better-auth's `verification` table, so a rebuild does not break an in-flight sign-in. Session guard, me.controller, dev-login and terminal call `auth.api` through the facade unchanged. No SSE; web refetches `auth-methods` and the admin list through TanStack Query.

Failure. Plugin config invalid or secret missing: that method is left out of the auth instance and `auth-methods`, logged without values. Discovery failure at sign-in redirects to the error page as today.

### Data model

Migration: `0073_platform_login_methods.sql` (new; the drizzle journal is updated; applied migrations are never edited).

```mermaid
erDiagram
    PLATFORM_LOGIN_METHODS {
        uuid id PK
        text slug UK
    }
    PLATFORM_AUDIT_LOG ||--o{ PLATFORM_LOGIN_METHODS : "records changes to (new table)"
    USER ||--o{ ACCOUNT : "has"
    ACCOUNT }o--o| PLATFORM_LOGIN_METHODS : "provider_id matches slug (no foreign key)"
```

#### platform_login_methods (new; scope: platform)

| Field      | Type        | Null | Default | Key / index | Change | Notes                                                                                  |
| ---------- | ----------- | ---- | ------- | ----------- | ------ | -------------------------------------------------------------------------------------- |
| id         | uuid        | no   | generated | primary key | added  |                                                                                        |
| plugin_id  | text        | no   | none    | none        | added  | Login plugin id.                                                                       |
| slug       | text        | no   | none    | unique      | added  | better-auth providerId and callback segment; immutable; check matches ProviderId regex; check: equals the plugin id or starts with `<pluginId>-`. |
| name       | text        | no   | none    | none        | added  | Admin-given display name; unique per BR-13.                                            |
| config     | jsonb       | no   | none    | none        | added  | Non-secret fields only.                                                                |
| enabled    | boolean     | no   | true    | none        | added  |                                                                                        |
| created_at | timestamptz | no   | now     | none        | added  |                                                                                        |
| updated_at | timestamptz | no   | now     | none        | added  | Also feeds the replica change check.                                                   |
| updated_by | text        | yes  | none    | none        | added  | Null for first-run setup.                                                              |

RLS: none; platform data with no `org_id`, a documented exception like `platform_admins` and `platform_prompt_templates`. Grants SELECT, INSERT, UPDATE, DELETE to `agentdesk_app`. No secret is stored in this table. No backfill (no import of legacy env).

### API

| Method | Path                                         | Who may call it                                         | Request                                                    | Response                                   | Contract |
| ------ | -------------------------------------------- | ------------------------------------------------------- | ---------------------------------------------------------- | ------------------------------------------ | -------- |
| GET    | `/api/platform/login-plugins`                | Platform admin (`platform-setting:read`)                | none                                                       | list of `LoginPluginDto`                   | `LoginPluginDto` in `packages/contracts/src/schemas/login-methods.ts` |
| GET    | `/api/platform/login-methods`                | Platform admin (`platform-setting:read`)                | page query                                                 | page of `LoginMethodDto`                   | `LoginMethodDto` |
| POST   | `/api/platform/login-methods`                | Platform admin (`platform-setting:update`)              | `CreateLoginMethodRequest` {pluginId, slug, name, config, secrets} | 201 `LoginMethodDto`; 409 slug or name taken; 422 field errors | `CreateLoginMethodRequest` |
| PATCH  | `/api/platform/login-methods/:loginMethodId` | Platform admin (`platform-setting:update`)              | `UpdateLoginMethodRequest` partial {name, enabled, config, secrets (replace only keys sent)} | `LoginMethodDto`; 404 unknown; 409 would leave no enabled method while dev login is off | `UpdateLoginMethodRequest` |
| DELETE | `/api/platform/login-methods/:loginMethodId` | Platform admin (`platform-setting:update`)              | none                                                       | 204; 409 same last-method rule             | none |
| GET    | `/api/auth-methods` (existing)               | Public                                                  | none                                                       | `SignInMethodsDto` `{ setupRequired, methods: [{ id (slug), name, pluginId, logo }] }`, enabled methods only, never a secret; the `github` and `oidc` keys are removed (api and web change together) | `SignInMethodsDto` |
| GET    | `/api/login-setup/login-plugins`             | Public, requires header `x-setup-code`                  | none                                                       | list of `LoginPluginDto`; 403 wrong or missing code; 404 when any method row exists | `LoginPluginDto` |
| POST   | `/api/login-setup/login-methods`             | Public, requires header `x-setup-code`                  | `CreateLoginMethodRequest`                                 | 201 `LoginMethodDto`; 403 wrong or missing code; 404 when any method row exists; 422 field errors | `CreateLoginMethodRequest` |

Contracts. `LoginPluginDto` {id, displayName, logo, fields (ConnectField shape), guidance steps/links/docsUrl, callbackUrl template}; `LoginMethodDto` {id, pluginId, slug, name, enabled, non-secret config, `secretsSet` key list only, callbackUrl, updatedAt, updatedBy}.

Access. Every route gets a `routeAccess` entry: platform routes `platform('platform-setting:read|update')`; setup routes and `GET /api/auth-methods` are `public` kind. No change to `access.ts` and no access migration. The better-auth `/auth/*` allow-list is unchanged (`/sign-in/social`, `/callback/*`, `/link-social` already serve generic providers). No webhooks, no WebSocket.

First-run setup. The setup code is 32 random bytes, generated at API boot when no method row exists and none is stored (a stored code is kept, create-if-absent, so a restart or a second replica never replaces it; when a row exists a stale stored code is deleted at boot; row and no code: nothing), kept only in the SecretStore as `platform-login-setup-code`, never logged. It is read from the `x-setup-code` header only, compared in constant time. The POST runs in one transaction under an advisory lock, re-checks that no row exists, creates the method enabled, writes the audit row (actor null, source `first-run-setup`) and deletes the code. `setupRequired` is true only when no method row exists.

Reading the code (both lines are in `docs/runbooks/platform-setup.md`; the code is shown nowhere else, not in logs, API or web):

- Kubernetes: `kubectl -n agentdesk get secret platform-login-setup-code -o jsonpath='{.data.value}' | base64 -d` (`APP_NAMESPACE` defaults to `agentdesk`; the line uses `agentdesk`, otherwise replace it).
- Local fake stack, from the repo root: `node -p "require('./.agentdesk/fake/secrets/platform-login-setup-code.json').value"` (the file is `$FAKE_STATE_DIR/secrets/platform-login-setup-code.json`, mode 0600; default `FAKE_STATE_DIR` is `.agentdesk/fake`).

Code lost or deleted while no method row exists: a missing code is not regenerated per request; the routes answer 403 as for a wrong code, and a new code is made at the next API boot by the create-if-absent rule. To replace a code on purpose: delete the secret (`kubectl -n agentdesk delete secret platform-login-setup-code`, or `rm .agentdesk/fake/secrets/platform-login-setup-code.json`), then restart the API (a pod restart; `devbox run stop` then `devbox run dev` locally). A restart with the code still stored never replaces it.

Audit. `login_method.created|updated|enabled|disabled|deleted` in `platform_audit_log`; payloads hold changed field keys only, never values.

Naming: every path follows `docs/conventions/backend.md` §12.

### Folder structure

Paths follow the nearest siblings (Agent call: architecture).

```text
packages/plugin-sdk/
└── src/
    ├── login.ts                         # A  LoginManifest, LoginRuntime, LoginPackage, LoginProfile schemas and types
    ├── index.ts                         # M  export login
    ├── version.ts                       # M  CONTRACT_VERSION 2.5.0
    └── testkit/
        ├── login.ts                     # A  login contract checks
        └── index.ts                     # M  export login checks

plugins/
├── github/
│   ├── src/login.ts                     # A  githubLogin
│   ├── src/index.ts                     # M  export githubLogin
│   └── test/
│       ├── login.test.ts                # A
│       └── fixtures/login-*.json        # A  scrubbed recordings
├── gitlab/
│   ├── src/login.ts                     # A  gitlabLogin (optional baseUrl)
│   ├── src/index.ts                     # M
│   └── test/ (login.test.ts, fixtures)  # A
├── google/                              # A  package.json, tsconfig.json, vitest.config.ts, src/{index,login,manifest}.ts, test/login.test.ts, fixtures
├── keycloak/                            # A  same layout; realm and base URL fields
└── oidc/                                # A  same layout; issuer and name fields

pnpm-workspace.yaml, pnpm-lock.yaml      # M  only as pnpm needs for the three packages (approved)
scripts/check-plugin-boundaries tests    # M  only if the glob needs it

packages/core/
├── package.json                         # M  depend on the three new plugin packages
└── src/
    ├── providers/builtin.ts             # M  BUILTIN_LOGIN_PACKAGES
    ├── login/{registry,resolve,index}.ts # A  login registry and method resolution, with test/login-*.test.ts
    ├── index.ts                         # M
    └── config.ts                        # M  remove GITHUB_CLIENT_ID/SECRET, AUTH_OIDC_PROVIDERS and the issuer superRefine (test/config.test.ts M)

packages/contracts/
└── src/
    ├── schemas/login-methods.ts         # A  LoginPluginDto, LoginMethodDto, Create/UpdateLoginMethodRequest (+ test)
    ├── schemas/auth-methods.ts          # M  SignInMethodsDto
    └── routes.ts, route-access.ts, index.ts  # M  routes, routeAccess entries (and their tests)

packages/db/
├── migrations/0073_platform_login_methods.sql  # A  table, grants, constraints
├── migrations/meta/_journal.json        # M
├── src/schema/platform.ts               # M  platform_login_methods
└── test/platform-login-methods.int.test.ts # A

apps/api/
├── src/login-methods/
│   ├── login-methods.module.ts          # A
│   ├── login-methods.controller.ts      # A  platform routes
│   ├── login-methods.service.ts         # A
│   ├── login-setup.controller.ts        # A  public setup routes
│   └── setup-code.ts                    # A  generate, keep, delete, constant-time compare (unit tests alongside)
├── src/auth/
│   ├── auth-facade.ts                   # A  rebuildable facade (+ test)
│   ├── auth.ts, auth.module.ts, auth.controller.ts, auth-methods.controller.ts # M
│   ├── identity-provider-source.ts      # M  keep mapOidcProfile and isEmailTaken, delete the config source (+ test M)
│   ├── allowed-paths.test.ts            # M
│   └── provider-tokens.int.test.ts      # M
├── src/app.module.ts, bootstrap.ts, seed-dev-admin.ts # M
├── src/dev/fake-oidc.controller.ts      # M  only if the seed needs it
└── test/
    ├── auth.int.test.ts, authz.int.test.ts, skeleton.int.test.ts, fake-oidc.int.test.ts # M
    ├── helpers/oidc-stub.ts, helpers/github-oauth-stub.ts # M
    ├── login-methods.int.test.ts        # A
    └── login-setup.int.test.ts          # A

apps/web/
├── src/app/routes/
│   ├── platform.login-methods.tsx       # A
│   └── sign-in.tsx, profile.tsx         # M
├── src/features/
│   ├── chrome/nav.ts                    # M  "Login methods" in platformMenu
│   ├── platform/                        # A  login-method queries and mutations
│   ├── auth/signInMethods.ts            # M
│   └── profile/queries.ts, mutations.ts # M
├── src/screens/
│   ├── PlatformLoginMethods.tsx         # A
│   ├── SignIn.tsx, Profile.tsx, index.ts, storyIds.ts # M
│   └── entry.stories.tsx, platform.stories.tsx # M
├── src/components/{LoginMethodRow,LoginMethodDialog,SetupGuidance}.tsx # A  with stories and tests
├── src/mocks/{dto,msw}                  # A/M  login fixtures and handlers
├── design/next-stories/<slug>/          # A  via next-stories.mjs (not made by hand)
└── e2e/
    ├── mock/sign-in-methods.spec.ts     # M
    ├── mock/platform-login-methods.spec.ts # A
    ├── mock/login-first-run.spec.ts     # A  (testing area)
    ├── local/sign-in-oidc.spec.ts, onboarding-signin.spec.ts, user-mappings.spec.ts # M
    ├── local/platform-login-methods.spec.ts # A
    ├── local/login-first-run.spec.ts    # A  (testing area)
    └── local/helpers.ts                 # M  addLoginMethod, removeLoginMethod, postLoginSetup

.env.example                             # M  remove the env lines
.github/workflows/ci.yml, coverage-thresholds.json # M  DEFERRED follow-up for a human (protected files), not part of the main implementation: unit matrix entries and coverage thresholds for the three new plugin packages
docs/
├── adr/0100-*.md, 0103-*.md, 0105-*.md  # M
├── conventions/security.md              # M
└── runbooks/platform-setup.md, connect-github-app-local.md # M
```

The config-based provider source code and its tests are replaced, and the GitHub and OIDC env lines in docs are deleted.

### Third-party libraries

| Library | New or existing | Used for | Approval |
| ------- | --------------- | -------- | -------- |
| better-auth (genericOAuth) | existing | One generic OAuth path for every login plugin | existing |
| zod | existing | Plugin config and contract schemas | existing |
| drizzle | existing | `platform_login_methods` access | existing |

No new third-party library.

### Services and integrations

| Service | New or existing | How it is used |
| ------- | --------------- | -------------- |
| Postgres | existing | `platform_login_methods`, `platform_audit_log` |
| SecretStore | existing | `platform-login-<loginMethodId>` (client secrets), `platform-login-setup-code` |
| better-auth | existing | Rebuilt per method change; handles OAuth state and callbacks |
| Each identity provider's HTTP API | existing | Called through `PluginDeps.fetch` (guarded: refuses localhost and private hosts); when dev login is on, the host passes an unguarded fetch so the dev fake OIDC at localhost works (production config already refuses dev login) |

Existing gap kept: the guarded fetch blocks a private self-hosted GitLab or Keycloak. better-auth's own discovery fetch is not guarded (as today); the issuer must be https except with dev login.

### Configuration

| Name | Kind | Added or changed | Where it is set | Default | Used by | Purpose |
| ---- | ---- | ---------------- | --------------- | ------- | ------- | ------- |
| `GITHUB_CLIENT_ID` | env var | removed | `.env.example`, `packages/core` config schema | none | apps/api | Retired; first-run setup replaces it |
| `GITHUB_CLIENT_SECRET` | env var | removed | `.env.example`, `packages/core` config schema | none | apps/api | Retired |
| `AUTH_OIDC_PROVIDERS` | env var | removed | `.env.example`, `packages/core` config schema | none | apps/api | Retired; admin-managed OIDC methods replace it |
| `platform-login-<loginMethodId>` | secret | added | SecretStore | none | apps/api | Client secret fields of one method |
| `platform-login-setup-code` | secret | added | SecretStore | generated at boot when no method row exists | apps/api | One-time first-run setup code |

Leftover values of the removed env vars are ignored; if the config schema rejects unknown env vars it ignores them with a warning (to verify in code). No new env var.

### Other decisions

- Sensitive paths: auth, secrets/tokens, migration, and an unauthenticated setup route guarded only by the setup code. `review:sensitive` and a high-effort security review.
- ADR edits in the same PR: 0103 (Sign-in methods, `GET /api/auth-methods`), 0105 (login plugin parts, contract 2.5.0, gap list), 0100 (the `GITHUB_*` env line), plus `security.md` and `runbooks/platform-setup.md` references. No new ADR (topics are covered).
- Deleting a method leaves `account` rows (documented gap).
- No worker, runner or Kubernetes change. Admin-entered text (issuer, baseUrl, names) is validated by the plugin's Zod config (https URL) and is used only as fetch targets and data, never interpolated into shell, k8s or SQL.
- Dev stack: `seed-dev-admin.ts` seeds dev OIDC methods when dev login is on and the db host is loopback (dev only, not an import).

## UI and Storybook

Screens and components this changes:

- New route `/platform/login-methods` (`platform.login-methods.tsx`, screen `PlatformLoginMethods`) with a "Login methods" item in `platformMenu` after "Platform admins". States: loading (Skeleton rows, aria-busy), empty ("No login methods yet" + Add button), error (RouteLoadError with Retry and request id), forbidden ("You don't have access"), ready, row busy (toggle/remove in flight), disabled row.
- New `LoginMethodRow` (components/): mark, name, plugin label, status (Enabled/Disabled, glyph + text), Edit / Enable|Disable / Remove. States: enabled, disabled, busy.
- New `LoginMethodDialog` (components/), built beside `ConnectDialog` sharing its field renderer: step 1 picks a plugin, step 2 shows guidance and fields. States: plugin list loading, empty, error; step 2 default, saving (fields read-only, not closable), field error, form error, edit with stored secret. Add and edit are dialogs on the list page; no detail route.
- New `SetupGuidance` block inside the dialog: "Before you start" numbered steps, the callback URL in `CopyValue`, a docs link (new tab, rel noopener). Guidance text comes from the plugin manifest.
- Changed `/sign-in` (`SignIn.tsx`, route `sign-in.tsx`): generic buttons from the enabled-methods list, no GitHub special case. States: loading (skeleton buttons), ready (several, one), no enabled method (Banner "No sign-in method is set up. Ask a platform admin." with no buttons), error reading methods (Banner with Retry), per-button pending, the three existing sign-in error banners.
- First-run setup panel on `/sign-in`, shown when `setupRequired`: code entry (default, checking, wrong code), setup closed (404, including a lost race), plugin picker (loading, error), fields (reusing `LoginMethodDialog` in a page-embedded form variant: saving, field error, form error), success.
- Changed `Profile.tsx`: sign-in method list reads the same generic list (display only; no new control).

User flows:

- Add: Login methods → "Add login method" → dialog step 1 picks a plugin (radio cards) → Continue → step 2 guidance and fields → "Add login method" → row appears enabled; Toast "Login method added".
- Edit: row "Edit" → same step 2 dialog prefilled; secrets show "Stored" with a Replace action, never a value; blank secret keeps the old one; the slug field is read-only with the help "Set when the method was created. It cannot change." The slug is editable on create (see Agent calls).
- Enable/disable: row toggle or button; disabled removes the login button. Remove: row "Remove" → confirm dialog → row gone.
- Failure: field errors from problem+json on fields; other failure as form Banner with request id; input (not secrets) kept; the list refetches on focus.
- Sign-in: click a method button → that button "Signing in…" busy → redirect; failure returns with the existing banners.
- First-run setup: step 1 "Setup code" (password-type input; help names the exact commands, see Copy) → Continue ("Checking…" while it runs) → wrong code (403) field error "That setup code is not right."; closed (404) shows the warning Banner "Setup is closed." with "Sign in, or ask a platform admin." and the page refetches methods → step 2 plugin picker (loading, error with Retry, empty "No login plugins are available.") → step 3 guidance and fields, with Back to the picker → POST with the code ("Adding…" while it saves) → success Banner "Sign-in is ready" with "Sign in with an invited or platform admin email." and a primary "Sign in with {name}" button. The setup code is kept in component state only, sent in the header, excluded from the TanStack Query key and cache, never stored in URL or localStorage, and cleared on failure of any step other than field errors.

Copy (as the approved next stories draw it):

- Login methods page: "Login methods" (page and nav), "Add login method" (header action; with no rows only the empty state's action), empty state "No login methods yet", table columns Name, Type, Status, Updated (rows with no updater read "by first-run setup"), row buttons "Edit", "Disable"/"Enable" ("Working…" while busy), "Remove" (aria labels include the method name), "Enabled" / "Disabled", forbidden state "You don't have access" with "This area is for platform admins." and a "Go to projects" button, load error through RouteLoadError.
- Refusal above the list when the last enabled method is disabled or removed: Banner title "Could not disable {name}" (for a remove, the matching "Could not remove {name}"), detail "It is the last enabled method. Enable another one first.", and "Request ID: {id}".
- Remove confirm: title "Remove {name}?", body "The button leaves the login page and the stored secret is deleted. People who signed in only with it cannot sign in by it again.", buttons "Cancel" and "Remove" ("Removing…" while busy; not closable while busy).
- Add/edit dialog: titles "Add login method", "Edit login method", embedded "Set up login method"; step 1 legend "Login plugin", "Continue", error "Could not load login plugins" with Retry and request id, "No login plugins are available."; step 2 "Before you start", "Callback URL", docs link, Name (help "Shown on the sign-in button."), Slug (help on create "Ends the callback URL. It cannot change later."), fields from the manifest, "Stored encrypted. Leave it to keep it." with "Stored" and "Replace", "Back", "Cancel", "Add login method" / "Save changes" ("Adding…" / "Saving…"), name conflict "A login method with this name already exists.", required errors "{label} is required.", form error Banner with "Request ID: {id}".
- Sign-in page: h1 "Sign in to Agent Desk", lead "Hand tickets to Claude Code, and watch every run live in its own container.", buttons "Sign in with {name}" ("Signing in…" while pending), privacy line "We read your name and email from the account you choose. Nothing else.", "Could not load sign-in methods" with Retry, "No sign-in method is set up. Ask a platform admin.", and the existing errors "No invitation found for your email", "Sign-in failed" with "Request ID: {id}", "This email already has an Agent Desk account." with "Sign in the way you did before, then add this method from your profile."
- First-run setup panel: h1 "Set up how people sign in", lead "No sign-in method exists yet. Create the first one with the setup code from your operator.", "Setup code" with the help below, "That setup code is not right.", "Checking…", "Setup is closed." + "Sign in, or ask a platform admin.", "Sign-in is ready" + "Sign in with an invited or platform admin email."
- Setup code help (names the exact commands, consistent with the runbook; replaces the drawn "Read it with the setup command in the platform setup runbook. It works once."): on Kubernetes run `kubectl -n agentdesk get secret platform-login-setup-code -o jsonpath='{.data.value}' | base64 -d`; on the local stack run `node -p "require('./.agentdesk/fake/secrets/platform-login-setup-code.json').value"`. It works once. A lost code gives the same "That setup code is not right." message; the runbook says how to replace it (delete the secret, restart the API).

Existing banner copy is kept. Per-plugin guidance text comes from the manifest, not from web.

Visual design: tokens only. The sign-in redesign is one centered column (max about 420px) inside the app shell look: Brand, h1, lead, stacked full-width method buttons, privacy line, error banner; the "Proof of concept." footer and the fake "One ticket, two runs" sample pane are dropped and replaced by a short product-value line. Light and dark, stacks on narrow widths. The Login methods page is PageHeader + DataTable (rows stack on narrow widths); dialog width 480-560 with a scrolling body and fixed footer. Accessibility: real buttons, focus trap and focus return, Escape closes, field errors through Field (aria-invalid/describedby), status by glyph and text, sign-in buttons `aria-busy`, error banners `live="assertive"`, h1 then h2.

Data on screen: TanStack Query list query plus create/update/enable/remove mutations; every write invalidates the list and `offeredSignInMethodsQuery`; add and edit are not optimistic; enable/disable and remove show row busy then invalidate; errors Toast with the problem title. Forms use TanStack Form validated by the contracts request schema, fields from the plugin's declared fields. Marks come from `providerLogos` keys; web keeps `apps/web/src/provider-agnostic.test.ts` green.

Role-based UI: the page and nav item are for platform admins only (hint only, the API is the authority); non-admins get the forbidden state. The sign-in page is public.

Stories: `screens/platform.stories.tsx` adds "Login methods" (ready, loading, empty, error, forbidden, busy row, dialogs); `screens/entry.stories.tsx` updates "Sign in" (several methods, one method, loading, none enabled, pending, each error banner) and adds "Sign in, set up (code)", "wrong code", "plugin picker", "fields", "saving", "closed", "ready"; `components/` adds `LoginMethodRow`, `LoginMethodDialog`, `SetupGuidance`; `ds/` none; new `@/mocks` fixtures for the five login plugin manifests and login method rows.

Next stories: `apps/web/design/next-stories/login-provider-plugins/`: Components/LoginMethodDialog#PickPlugin, #PickLoading, #PickEmpty, #PickError, #FieldsGithub, #FieldsKeycloak, #FieldsGitlabOptional, #Saving, #FieldErrors, #NameTaken, #FormError, #EditStoredSecret, #Embedded; Components/LoginMethodRow#Enabled, #Disabled, #Busy, #LongName, #FirstRunSetup; Components/SetupGuidance#Default, #LongCallbackUrl; Screens/Entry#SignIn, #SignInNoInvitation, #SignInMethods, #SignInOneMethod, #SignInLoading, #SignInMethodsError, #SignInNoMethod, #SignInSigningIn, #SignInError, #SignInEmailUsed, #SignInSetupCode, #SignInSetupChecking, #SignInSetupWrongCode, #SignInSetupPlugins, #SignInSetupPluginsLoading, #SignInSetupPluginsError, #SignInSetupFields, #SignInSetupFieldErrors, #SignInSetupFormError, #SignInSetupSaving, #SignInSetupClosed, #SignInSetupReady, #SignInPhone, #SignInSetupPhone; Screens/Platform#PlatformLoginMethods, #PlatformLoginMethodsLoading, #PlatformLoginMethodsEmpty, #PlatformLoginMethodsError, #PlatformLoginMethodsForbidden, #PlatformLoginMethodsBusy, #PlatformLoginMethodsLastEnabled, #PlatformLoginMethodsAdd, #PlatformLoginMethodsEdit, #PlatformLoginMethodsRemoveConfirm, #PlatformLoginMethodsRemoving, #PlatformLoginMethodsPhone. Approved by the human. The folder also holds a local `LoginPluginPicker` (radio, mark and name aligned on one centre; the human asked for this fix) and `FirstRunSetup`, both to be promoted with the stories.

**Blocker: stories first.** The plan's first task promotes the next stories into `apps/web/src`; before it is done, no task that implements this UI in `apps/web/src/{app,features}` or wires it to data starts. No UI implementation work begins until that is done.

## Testing

Confirmed by the human at planning time.

| Rule  | Behaviour                                                                 | Layer                  | Where the test lives                                                                 | E2E env |
| ----- | ------------------------------------------------------------------------- | ---------------------- | ------------------------------------------------------------------------------------ | ------- |
| BR-1  | "Login methods" nav item for platform admins                              | unit, e2e              | `apps/web/src/features/chrome/nav.ts` unit test; `apps/web/e2e/mock/platform-login-methods.spec.ts` | mock    |
| BR-2  | Non-platform-admin gets 403, forbidden state; org owner cannot open the page | integration, e2e    | `apps/api/test/login-methods.int.test.ts`; mock forbidden case; `apps/web/e2e/local/platform-login-methods.spec.ts` | local   |
| BR-3  | Empty state with Add action                                               | component/story, e2e   | `PlatformLoginMethods` story; `apps/web/e2e/mock/platform-login-methods.spec.ts`     | mock    |
| BR-4  | List shows name, plugin kind, status                                      | component/story, e2e   | `LoginMethodRow` and `PlatformLoginMethods` stories; mock `platform-login-methods.spec.ts` | mock |
| BR-5  | Plugin picker lists the five plugins                                      | component/story, e2e   | `LoginMethodDialog` story; mock `platform-login-methods.spec.ts`                     | mock    |
| BR-6  | Dialog shows fields, guidance and callback URL                            | unit, component/story, e2e | `plugins/<id>/test`; `LoginMethodDialog` story; mock `platform-login-methods.spec.ts` | mock |
| BR-7  | Missing or invalid field named, nothing saved                             | integration, e2e       | `apps/api/test/login-methods.int.test.ts`; mock `platform-login-methods.spec.ts`     | mock    |
| BR-8  | Saved method listed enabled after reload; secrets never shown             | integration, e2e       | `apps/api/test/login-methods.int.test.ts`; mock and local `platform-login-methods.spec.ts` | local |
| BR-9  | Blank secret keeps old; new value replaces                                | integration, e2e       | `apps/api/test/login-methods.int.test.ts`; mock `platform-login-methods.spec.ts`     | mock    |
| BR-10 | Disable hides button; enable restores                                     | integration, e2e       | `apps/api/test/login-methods.int.test.ts`; local `platform-login-methods.spec.ts`    | local   |
| BR-11 | Remove after confirm leaves list and login page                           | integration, e2e       | `apps/api/test/login-methods.int.test.ts`; local `platform-login-methods.spec.ts`    | local   |
| BR-12 | Last enabled method refused (409), unchanged                              | unit, integration, e2e | `packages/core/test`; `apps/api/test/login-methods.int.test.ts`; local `platform-login-methods.spec.ts` | local |
| BR-13 | Name taken shows conflict                                                 | integration, e2e       | `apps/api/test/login-methods.int.test.ts`; mock `platform-login-methods.spec.ts`     | mock    |
| BR-14 | One button per enabled method                                             | integration, e2e       | `apps/api/test/login-methods.int.test.ts`; mock `sign-in-methods.spec.ts`            | mock    |
| BR-15 | Methods exist, none enabled: message, no buttons, no setup entry          | integration, e2e       | `apps/api/test/login-methods.int.test.ts`; mock `sign-in-methods.spec.ts`            | mock    |
| BR-16 | Click goes to provider, lands signed in with redirect kept                | integration, e2e       | api stubs per plugin; `apps/web/e2e/local/platform-login-methods.spec.ts` (generic OIDC via the fake issuer) | local |
| BR-17 | Existing failure messages                                                 | integration, e2e       | api integration; `apps/web/e2e/local/sign-in-oidc.spec.ts`, `onboarding-signin.spec.ts` | local |
| BR-18 | Loading state and error state with retry                                  | component/story, e2e   | `SignIn` stories; mock `sign-in-methods.spec.ts`                                     | mock    |
| BR-19 | Button appears without restart                                            | integration, e2e       | `apps/api/src/auth` facade integration; local `platform-login-methods.spec.ts`       | local   |
| BR-20 | Same account via migrated GitHub method                                   | integration            | api integration with `github-oauth-stub` (slug `github`); `packages/db/test/*.int.test.ts` | —  |
| BR-21 | Legacy env no longer enables sign-in                                      | unit                   | `packages/core` config test; `.env.example` check                                    | —       |
| BR-22 | Guidance and exact redirect URL                                           | unit, e2e              | `plugins/<id>/test`; mock `platform-login-methods.spec.ts`                           | mock    |
| BR-23 | Platform admin who is an org member: nothing org-scoped changes           | integration, e2e       | `apps/api/test/login-methods.int.test.ts`; local `platform-login-methods.spec.ts`    | local   |
| BR-24 | Audit entry without secrets                                               | integration, e2e       | `apps/api/test/login-methods.int.test.ts`; local `platform-login-methods.spec.ts`    | local   |
| BR-25 | Redesigned look, light/dark, responsive                                   | component/story, e2e   | `SignIn` stories (axe); mock `sign-in-methods.spec.ts` (phone width, dark)           | mock    |
| BR-26 | Setup entry and code prompt when no row exists                            | component/story, e2e   | `SignIn` stories; `apps/web/e2e/mock/login-first-run.spec.ts`                        | mock    |
| BR-27 | Setup creates first enabled method and shows its button                   | integration, e2e       | `apps/api/test/login-setup.int.test.ts`; mock `login-first-run.spec.ts`              | mock    |
| BR-28 | Setup closed (404) when any row exists                                    | integration, e2e       | `apps/api/test/login-setup.int.test.ts`; local `login-first-run.spec.ts`             | local   |
| BR-29 | Invalid field in setup: field errors, nothing saved, code still valid     | integration, e2e       | `apps/api/test/login-setup.int.test.ts`; mock `login-first-run.spec.ts`              | mock    |
| BR-30 | Missing or wrong code 403, nothing revealed                               | unit, integration, e2e | `apps/api/test/login-setup.int.test.ts`; mock `login-first-run.spec.ts`              | mock    |
| BR-31 | Concurrent setup: one 201, other refused, one row                         | integration            | `apps/api/test/login-setup.int.test.ts` (DB transaction and lock, not timing)        | —       |
| BR-32 | Setup audit row, actor null, no secrets                                   | integration            | `apps/api/test/login-setup.int.test.ts`                                              | —       |
| BR-33 | Code stops working after success; button shown                            | integration, e2e       | `apps/api/test/login-setup.int.test.ts`; mock `login-first-run.spec.ts`              | mock    |
| BR-35 | Restart with no row keeps the stored code; with a row none exists; lost code gives 403 and a new code at next boot | unit, integration | `apps/api/src/auth/*.test.ts`; `apps/api/test/login-setup.int.test.ts` | — |
| —     | Auth facade rebuild when methods change; in-flight OAuth state survives   | integration            | `apps/api/src/auth`, `apps/api/test`                                                 | —       |
| —     | Secrets only in SecretStore (`platform-login-<id>`), never in Postgres, audit, API, logs | integration | `apps/api/test/login-methods.int.test.ts`                                       | —       |
| —     | Per-plugin profile gates (unverified, missing email, EMAIL_ALREADY_USED)  | unit, integration      | `plugins/<id>/test`; `apps/api/src/auth`                                             | —       |
| —     | `/auth` allow-list unchanged                                              | unit                   | `apps/api/src/auth/allowed-paths.test.ts`                                            | —       |
| —     | Existing `account.provider_id='github'` rows match slug `github`; slug takeover rejected | integration | `packages/db/test/*.int.test.ts`; `apps/api/test`                              | —       |
| —     | Invalid config or missing secret leaves only that method out              | unit, integration      | `apps/api/src/auth`                                                                  | —       |
| —     | Replica notices change within about 5 s                                   | unit                   | `apps/api/src/auth` (clock injected, no real sleep)                                  | —       |
| —     | Plugin isolation                                                          | unit (lint)            | `scripts/check-plugin-boundaries.test.ts` with the new plugin directories            | —       |
| —     | Contract 2.5.0, route table, schemas, routeAccess entries                 | contract               | `packages/plugin-sdk`, `packages/contracts/src/*.test.ts`                            | —       |

Other layers: plugin units use `recordedTransport` and `runContractChecks`, with new login-plugin checks in `packages/plugin-sdk/src/testkit`. Web states use stories (smoke + axe) and `*.route.test.tsx` with MSW. The migration test applies over existing user, account (provider_id `github` and OIDC ids) and `platform_audit_log` rows and asserts the grant set as `agentdesk_app`.

### Not provable by e2e

- BR-20 (same account via migrated GitHub): real GitHub is unavailable offline; proven by api integration with `github-oauth-stub` and db integration.
- BR-21: not a user-visible flow; proven by a config unit test and the `.env.example` check.
- BR-16 per real provider: only generic OIDC through the fake issuer runs in e2e; the other plugins use stubs in api integration.
- BR-26 to BR-27, BR-29, BR-30, BR-33 in the local stack: the local stack is seeded with dev methods so setup is closed; the open path is proven by api integration and mock e2e, the local spec covers only BR-28 (setup entry absent, POST answers 404 with a code).
- BR-31 and BR-35: concurrency and restart are not driven through a browser; api integration proves them.
- Runbook recovery SQL: a manual operator step, documentation only, no automated test.

### Fakes and fixtures

- Existing: `oidc-stub.ts`, `github-oauth-stub.ts`, `recordedTransport`, `MemorySecretStore`, the fake issuer (`apps/api/src/dev/fake-oidc.controller.ts`).
- New: scrubbed recorded fixtures for gitlab, google, keycloak under `plugins/<id>/test/fixtures`; a fake login plugin in `plugins/fake`; `MemorySecretStore` seeded with `platform-login-setup-code`; `apps/web/src/mocks/dto` `loginPlugins` (five manifests as data), `loginMethods`, updated `signInMethods` (replaces `{github, oidc}`), parsed in `mocks/msw/contract.test.ts`; MSW scenarios none, one, several, error, forbidden, `first-run` (setup routes check `x-setup-code === 'test-setup-code-not-real'`, 403 otherwise, flips to normal after success); e2e local helpers `addLoginMethod`, `removeLoginMethod`, `postLoginSetup(code)` with cleanup of created methods in afterAll.
- The guarded fetch refuses private hosts in production, and the unguarded dev fetch is used only when dev login is on (tested).

### Security tests

- Platform routes through the real guard: 401 unauthenticated, 403 org owner/admin/member, 200 platform admin; org A owner cannot read or list; a project-scope admin gets nothing; role-based e2e: an org owner cannot open `/platform/login-methods`.
- Setup routes: anonymous allowed only while no method row exists; any row (enabled or disabled) gives 404 on both routes even with a valid code and `setupRequired` false; missing or wrong code 403 with no plugin list or hint; header only (code in query or body ignored); constant-time compare; no secret and no code in responses, logs, audit payload, errors or problem+json (serialized output scan); concurrency yields one row; both routes have a `routeAccess` entry of public kind; a session of a non-admin gets the same result.
- Secrets absent from the DB row, audit payload (changed keys only), API responses (`secretsSet` only), errors and logs; blank secret keeps the old one; delete removes the SecretStore entry.
- Lockout: disabling or deleting the last enabled method is 409 unless dev login is on, and a refusal changes nothing; dev-login-only installs are unaffected.
- Untrusted text: names, issuer and baseUrl never reach SQL or shell; https-only issuer outside dev; admin-entered names render as text; provider error text is never shown.
- Slug takeover: a slug not matching the plugin id or `<id>-*` is rejected.
- `/auth` allow-list test unchanged and green; email gates per plugin.

### Coverage risks

- The auth sensitive group (`apps/api/src/auth/**`, 90/72) while `auth.ts` becomes a facade and `identity-provider-source.ts` is replaced; the setup-code module sits there too and uses secrets: every branch (no code, wrong length, wrong value, closed, race, regenerate) has a test listed above.
- New plugin packages (google, keycloak, oidc) need `unit` matrix entries in `.github/workflows/ci.yml`, `ci-shards` entries if integration, `coverage-thresholds` entries and `*.int.test.ts` naming for Docker tests (check-test-split). The CI matrix and coverage-threshold entries for the three packages are a deferred human follow-up (protected files, plan Task 22); the main implementation does not build them and nothing depends on them.
- Removing the env and import code removes lines and their tests together, so the baseline only rises. No ignores, no threshold changes (protected files wait for a human if touched).
- Old env-based tests are replaced by their new-mechanism equivalents, never deleted to go green.

## Needs approval

- `plugins/google` (`@agentdesk/plugin-google`): Google login plugin package. approved by the human
- `plugins/keycloak` (`@agentdesk/plugin-keycloak`): Keycloak login plugin package. approved by the human
- `plugins/oidc` (`@agentdesk/plugin-oidc`): generic OIDC login plugin package. approved by the human

## Agent calls

- Agent call: one table `platform_login_methods`, platform data with no `org_id` and no RLS (architecture: precedent `platform_admins`, `platform_prompt_templates`).
- Agent call: slug must equal the plugin id or start with `<pluginId>-` (architecture: stops a new method taking over existing `account.provider_id` rows such as `github`).
- Agent call: reuse `platform-setting:*` permissions, no change to `access.ts` (architecture: precedent `platformPromptTemplates`).
- Agent call: login contract is a new export, `CONTRACT_VERSION` 2.4.0 → 2.5.0, no existing type changes (architecture: additive).
- Agent call: GitLab login plugin has an optional `baseUrl` field (architecture: the existing GitLab plugin already supports self-hosted).
- Agent call: all built-in login plugins are always installable and `PROVIDER_PLUGINS` is not extended (architecture: an enabled DB row is the switch).
- Agent call: a rebuildable auth facade with a cached change check of about 5 s for other replicas (architecture: methods change at runtime without a restart).
- Agent call: the host passes an unguarded fetch only when dev login is on (architecture: the dev fake OIDC at localhost must work; production config already refuses dev login).
- Agent call: setup code at boot is create-if-absent when no row exists, and a stale code is deleted when a row exists (architecture: a closed setup leaves no live credential).
- Agent call: first-run setup uses two public routes guarded by `x-setup-code` (architecture: with no method nobody can sign in, so setup cannot sit behind a session).
- Agent call: dev stack seeds dev OIDC methods in `seed-dev-admin.ts` when dev login is on and the db host is loopback (architecture: replaces the retired env OIDC list for local development).
- Agent call: a method is `enabled` or `disabled`; edit/toggle moves it; removal deletes it; the last-enabled-method guard returns 409 while dev login is off (business: same idea as last-owner rules, ADR-0103).
- Agent call: no extra input limits beyond the field patterns and length caps in contracts (business).
- Agent call: duplicate name or slug gives 409; two admins editing is last save wins; disabled or removed methods affect only new sign-ins (business: simplest rule consistent with ADR-0103).
- Agent call: the admin and login pages show only admin-entered names and plugin manifest text; provider error text is never shown (business: untrusted text rule).
- Agent call: the migrated GitHub method keeps provider id `github` (business: existing accounts, links and the Profile keep working).
- Agent call: saving makes the button appear or disappear immediately (business: no restart).
- Agent call: environment values left set are ignored (business: config no longer reads them).
- Agent call: setup creates only the method; the operator still needs a `platform_admins` row or invitation (business: unchanged ADR-0103 rule).
- Agent call: no separate detail route; add and edit are dialogs on the list page (ui-ux: same as the Platform admins add dialog).
- Agent call: `LoginMethodDialog` is built beside `ConnectDialog` sharing its field renderer (ui-ux: `ConnectDialog` is bound to provider connect methods).
- Agent call: UI copy as listed under UI and Storybook (ui-ux: existing sentence-case style).
- Agent call: sign-in redesign is one centered column, the POC footer and sample pane dropped and replaced by a short product-value line (ui-ux: requirement says match the current app, not the POC).
- Agent call: first-run setup is a panel on `/sign-in`, no new route (ui-ux: one fewer screen).
- Agent call: setup code kept in component state only and excluded from the query cache (ui-ux: avoids leaking the code).
- Agent call: the slug field is editable on create, with the help "Ends the callback URL. It cannot change later.", and read-only on edit (ui-ux: the drawn stories show an editable slug field; the slug is immutable after create; the callback URL preview follows the slug typed).
- Agent call: the login methods list is unpaged in the stories; the API returns a page (`page`/`pageSize`, backend.md §11) and the screen shows the rows it receives; paging controls are not drawn (stories gap: the platform table holds a handful of rows).
- Agent call: copy for the empty state, the remove confirm, the last-enabled refusal and the sign-in page is as listed under Copy (stories gap: the spec had not worded it; the human approved the drawn copy).
- Agent call: the guidance steps, docs links and field examples in the stories are placeholder text; the real text lives in each plugin manifest and is reviewed with the plugins (stories gap).
- Agent call: no lock icon on stored secrets; "Stored" text with a Replace button is used (stories gap: the spec did not name an icon).
- Agent call: the provider logo keys `keycloak` and `oidc` (and any other key) missing from `providerLogos` show the first letter of the name; adding marks is a separate design task and is not in this change (stories gap: `ProviderMark` falls back to a letter).
- Agent call: no full local e2e of the first-run open path; it is proven by api integration and mock e2e, and the local spec covers only the closed state (testing: the local stack is seeded with enabled dev methods and cannot be restarted per case).

## Open questions

- None.

## E2E requirements

These rules are requirements. Each is what a user can see at the UI (the login page and the Platform Admin page; the API serves both); the feature is done when every case below passes as an e2e spec. Derived from this spec's business rules, its UI and Storybook copy and ADR-0103/0104/0105 as cited there, not from the code.

### Rules

| Id    | Category            | Rule                                                                                                                                                                                                                                          | Source                                       |
| ----- | ------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------- |
| BR-1  | permission          | When a platform admin opens Platform Admin, they see a "Login methods" entry → it opens the page.                                                                                                                                            | spec Business rules; UI and Storybook (nav)  |
| BR-2  | permission          | When a user who is not a platform admin opens the Login methods page URL or calls its API, they get access denied (403) and see no method or setting. First-run setup is not that page: it is public but needs the setup code (BR-30).      | spec Business rules; Tenancy and permission  |
| BR-3  | empty-state         | When no method was added, the admin sees an empty state with an "Add login method" action.                                                                                                                                                   | spec Business rules; UI and Storybook (Copy) |
| BR-4  | display             | When methods exist, the admin sees a list with name, plugin kind, enabled/disabled status.                                                                                                                                                   | spec Business rules; UI and Storybook (Copy) |
| BR-5  | display             | When the admin chooses Add, they see the available login plugins (GitHub, GitLab, Google, Keycloak, OIDC) to select.                                                                                                                         | spec Business rules                          |
| BR-6  | display             | When the admin selects a plugin, a dialog shows that plugin's required fields (client id, secret, issuer etc.) and setup guidance including the callback URL to register.                                                                    | spec Business rules; UI and Storybook (Copy) |
| BR-7  | validation          | When the admin submits with a required field empty or invalid, the dialog names the field and nothing is saved.                                                                                                                              | spec Business rules; UI and Storybook (Copy) |
| BR-8  | persistence         | When the admin saves a valid method, it appears in the list as enabled, and after reload still does; secrets are never shown again.                                                                                                          | spec Business rules                          |
| BR-9  | persistence         | When the admin edits a method and leaves the secret blank, the method keeps working with the old secret; a new value replaces it.                                                                                                            | spec Business rules; UI and Storybook (Edit) |
| BR-10 | state               | When the admin disables a method, it shows disabled in the list and its button disappears from the login page; enabling brings it back.                                                                                                      | spec Business rules                          |
| BR-11 | state               | When the admin removes a method after confirming, it leaves the list and the login page.                                                                                                                                                     | spec Business rules; UI and Storybook (Copy) |
| BR-12 | state               | When the admin disables or removes the last enabled method, they are refused with a message and the method stays (refusal applies while dev login is off, see Limits and validation).                                                        | spec Business rules; UI and Storybook (Copy) |
| BR-13 | validation          | When the admin adds a method whose name is taken, the dialog shows a conflict error.                                                                                                                                                         | spec Business rules; UI and Storybook (Copy) |
| BR-14 | display             | When a person opens the login page, they see one button per enabled method, labelled with its name, none for disabled ones.                                                                                                                  | spec Business rules; UI and Storybook (Copy) |
| BR-15 | empty-state         | When methods exist but none is enabled (possible only with dev login on or by SQL), the login page shows "No sign-in method is set up. Ask a platform admin." with no buttons and no setup entry.                                           | spec Business rules                          |
| BR-16 | navigation          | When a person clicks a method button, they go to that provider, and after approval land signed in on the page they asked for (redirect kept).                                                                                                | spec Business rules                          |
| BR-17 | error               | When provider sign-in fails or is refused (no invitation, email unverified or missing, email already used), the login page shows the same messages as today.                                                                                 | spec Business rules; UI and Storybook (Copy) |
| BR-18 | loading             | While the methods load, the login page shows a loading state; if loading fails, an error state with retry.                                                                                                                                   | spec Business rules; UI and Storybook (Copy) |
| BR-19 | persistence         | When an admin adds a method, the button appears on the login page without a restart.                                                                                                                                                         | spec Business rules                          |
| BR-20 | compat              | When a person who signed in with GitHub before signs in with the migrated GitHub method, they reach the same account and orgs.                                                                                                               | spec Business rules                          |
| BR-21 | compat              | After upgrade, `GITHUB_CLIENT_*` and `AUTH_OIDC_PROVIDERS` values no longer enable any sign-in; until a method is created the login page shows the first-run setup entry (BR-26).                                                            | spec Business rules                          |
| BR-22 | display             | When the admin opens a method's setup guidance, they see steps and the exact redirect URL for that provider, drawn from the plugin.                                                                                                          | spec Business rules; Architecture (API)      |
| BR-23 | permission          | When a platform admin who is also an org member uses the page, nothing org-scoped changes; org members never see the page.                                                                                                                   | spec Business rules                          |
| BR-24 | audit               | When an admin adds, edits, enables, disables or removes a method, the Platform audit page shows an entry without secret values.                                                                                                              | spec Business rules; Architecture (Audit)    |
| BR-25 | display             | The login page matches the redesigned app look (tokens, sidebar-less layout), in light/dark, responsive.                                                                                                                                     | spec Business rules; UI and Storybook (Visual design) |
| BR-26 | conditional-display | When no method row exists, a person opening the login page sees the setup entry → it asks for the setup code, then shows plugin picker, guidance and fields.                                                                                 | spec Business rules; UI and Storybook (Copy) |
| BR-27 | flow                | When the operator in first-run setup picks a plugin, sees guidance, enters valid fields and saves, the first method is created enabled → the login page then shows its button and the setup entry is gone.                                   | spec Business rules; UI and Storybook (Copy) |
| BR-28 | state               | When any method row exists (enabled or disabled), the setup entry is gone and the setup API is refused (404); only the admin page can add methods.                                                                                          | spec Business rules; Architecture (API)      |
| BR-29 | validation          | When first-run setup is submitted with an invalid field, the same field errors as BR-7 show and nothing is saved.                                                                                                                            | spec Business rules                          |
| BR-30 | validation          | When the setup code is missing or wrong, the person is refused (403) with a message that the code is invalid, and nothing is saved or revealed (no plugin list, no hint).                                                                    | spec Business rules; UI and Storybook (Copy) |
| BR-31 | edge                | When two people submit first-run setup at once, one creates the first method and the other is refused (404) → no duplicates.                                                                                                                | spec Business rules                          |
| BR-32 | audit               | First-run creation writes an audit entry with no actor (source: first-run setup), no secrets.                                                                                                                                                | spec Business rules                          |
| BR-33 | state               | When first-run setup succeeds, the setup code stops working at once (a second use is refused, 404), the first method is enabled, and the login page shows its button.                                                                        | spec Business rules                          |
| BR-35 | lifecycle           | When the API restarts while no method row exists, the setup code is NOT replaced: the operator reads the same code again from the secret (keep-if-stored); once a row exists no code exists.                                                 | spec Business rules; Architecture (First-run setup) |

BR-34 was dropped by the human; its id is not reused.

### Test cases

#### BR-1: Login methods entry in Platform Admin

| Case   | Type       | Env  | Given                                  | Steps                                                                                   | Expected                                                                                  |
| ------ | ---------- | ---- | -------------------------------------- | --------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------- |
| TC-1.1 | positive   | mock | Signed in as a platform admin          | 1. Open Platform Admin. 2. Click the "Login methods" entry.                             | The menu lists "Login methods" after "Platform admins". The Login methods page opens at `/platform/login-methods`. |
| TC-1.2 | permission | mock | Signed in as an org owner, not a platform admin | 1. Open the app's navigation.                                                   | No "Login methods" entry is shown.                                                         |

#### BR-2: Non-platform-admin is refused

| Case   | Type       | Env   | Given                                              | Steps                                                                                     | Expected                                                                                          |
| ------ | ---------- | ----- | -------------------------------------------------- | ----------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------- |
| TC-2.1 | permission | mock  | Signed in as a non-platform-admin; mock "forbidden" scenario | 1. Open `/platform/login-methods` directly.                                       | The page shows "You don't have access" and "This area is for platform admins." with a "Go to projects" button. No method or setting is shown. |
| TC-2.2 | permission | local | Signed in as an org owner of an org; at least one method exists | 1. Open `/platform/login-methods` directly. 2. As the same session, request `GET /api/platform/login-methods`. | The page shows the forbidden state with no method name. The API answers 403 with no method data. |
| TC-2.3 | permission | local | Signed in as an org admin and as an org member (one run each) | 1. Request `GET /api/platform/login-plugins`. 2. Request `POST /api/platform/login-methods` with a valid body. | Both answer 403; nothing is created (the platform admin's list is unchanged). |
| TC-2.4 | negative   | local | Not signed in                                      | 1. Request `GET /api/platform/login-methods`.                                             | The API answers 401 and returns no method.                                                         |

#### BR-3: Empty state

| Case   | Type     | Env  | Given                                              | Steps                                  | Expected                                                                                   |
| ------ | -------- | ---- | -------------------------------------------------- | -------------------------------------- | ------------------------------------------------------------------------------------------ |
| TC-3.1 | positive | mock | Platform admin; mock scenario with no methods      | 1. Open Login methods.                 | The page shows "No login methods yet" with an "Add login method" action; no table rows.   |
| TC-3.2 | state    | mock | As TC-3.1                                          | 1. Click "Add login method" in the empty state. | The add dialog opens at the plugin step.                                          |
| TC-3.3 | boundary | mock | Platform admin; mock scenario with one method      | 1. Open Login methods.                 | The empty state is not shown; the list shows the method.                                    |

#### BR-4: List of methods

| Case   | Type     | Env  | Given                                                                  | Steps                    | Expected                                                                                                              |
| ------ | -------- | ---- | ---------------------------------------------------------------------- | ------------------------ | --------------------------------------------------------------------------------------------------------------------- |
| TC-4.1 | positive | mock | Platform admin; scenario with one enabled GitHub method "Company GitHub" and one disabled Keycloak method "Corp SSO" | 1. Open Login methods. | A table with columns Name, Type, Status, Updated. Row "Company GitHub" shows its plugin kind and "Enabled"; row "Corp SSO" shows its plugin kind and "Disabled". Each row has Edit, Disable or Enable, Remove buttons. |
| TC-4.2 | state    | mock | Scenario with a method created by first-run setup (no updater)         | 1. Open Login methods.   | That row's Updated cell reads "by first-run setup".                                                                    |

#### BR-5: Plugin picker

| Case   | Type     | Env  | Given                                    | Steps                                          | Expected                                                                                                         |
| ------ | -------- | ---- | ---------------------------------------- | ---------------------------------------------- | ---------------------------------------------------------------------------------------------------------------- |
| TC-5.1 | positive | mock | Platform admin on Login methods          | 1. Click "Add login method".                   | The dialog "Add login method" shows the legend "Login plugin" with exactly five choices: GitHub, GitLab, Google, Keycloak, OIDC, and a "Continue" button. |
| TC-5.2 | state    | mock | Mock scenario where plugin list is loading | 1. Click "Add login method".                 | The dialog shows a loading state for the plugin list.                                                            |
| TC-5.3 | negative | mock | Mock scenario where loading plugins fails | 1. Click "Add login method". 2. Click Retry.  | "Could not load login plugins" with Retry and "Request ID: {id}" is shown; Retry reloads the list.                |
| TC-5.4 | boundary | mock | Mock scenario returning no plugins       | 1. Click "Add login method".                   | The dialog shows "No login plugins are available."                                                                |

#### BR-6: Fields, guidance and callback URL

| Case   | Type     | Env  | Given                                       | Steps                                                                  | Expected                                                                                                                       |
| ------ | -------- | ---- | ------------------------------------------- | ---------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------ |
| TC-6.1 | positive | mock | Platform admin; add dialog open at step 1   | 1. Select Keycloak. 2. Click "Continue".                               | Step 2 shows "Before you start" with numbered steps, "Callback URL" with a copy control, a docs link, Name and Slug fields, and the Keycloak fields (including base URL and realm) and a client secret field. |
| TC-6.2 | positive | mock | As above                                    | 1. Select GitHub. 2. Click "Continue".                                 | Step 2 shows the GitHub fields (client id and client secret) and guidance; the fields differ from Keycloak's.                    |
| TC-6.3 | boundary | mock | As above                                    | 1. Select GitLab. 2. Click "Continue".                                 | The GitLab base URL field is shown and is not marked required.                                                                   |
| TC-6.4 | navigation | mock | Step 2 open                               | 1. Click "Back". 2. Click "Cancel" after reopening step 2.             | "Back" returns to the plugin picker; "Cancel" closes the dialog and the list is unchanged.                                       |

#### BR-7: Required or invalid field

| Case   | Type     | Env  | Given                                          | Steps                                                                                       | Expected                                                                                              |
| ------ | -------- | ---- | ---------------------------------------------- | ------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------- |
| TC-7.1 | negative | mock | Add dialog at step 2 for GitHub                | 1. Leave all fields empty. 2. Click "Add login method".                                    | Each required field shows "{label} is required." (for example "Name is required."). The dialog stays open; the list gains no row. |
| TC-7.2 | negative | mock | Add dialog at step 2 for GitHub, name and client id filled, client secret empty | 1. Click "Add login method".                       | Only the client secret field shows its required error; the dialog stays open; nothing is saved.        |
| TC-7.3 | negative | mock | Add dialog at step 2 for OIDC; issuer "http://idp.example.com" (http, not https) | 1. Fill other fields validly. 2. Click "Add login method". | The issuer field shows an error; nothing is saved. Depends on Q1.                                      |
| TC-7.4 | negative | mock | Add dialog at step 2 for GitHub; slug "gitlab-x" (does not equal `github` or start with `github-`) | 1. Fill other fields validly. 2. Click "Add login method". | The Slug field shows an error; nothing is saved. Depends on Q1.                       |
| TC-7.5 | positive | mock | Add dialog at step 2 for GitHub; slug "github-staging", all fields valid | 1. Click "Add login method".                                                | The dialog closes and the row appears (boundary: slug starts with `<pluginId>-`).                       |

#### BR-8: Saved method persists, secrets never shown

| Case   | Type        | Env   | Given                                         | Steps                                                                                                  | Expected                                                                                              |
| ------ | ----------- | ----- | --------------------------------------------- | ------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------- |
| TC-8.1 | positive    | local | Platform admin; no method named "E2E OIDC"    | 1. Add a generic OIDC method named "E2E OIDC" with valid issuer, client id and secret. 2. Reload the page. | Toast "Login method added". The row "E2E OIDC" shows "Enabled", before and after reload.          |
| TC-8.2 | persistence | local | The method from TC-8.1                         | 1. Click Edit on the row.                                                                              | The client secret shows "Stored" with a "Replace" action and the help "Stored encrypted. Leave it to keep it."; the secret value is shown nowhere on the page, and `GET /api/platform/login-methods` has no secret value. |
| TC-8.3 | positive    | mock  | Platform admin; mock scenario with no methods | 1. Add a GitHub method with valid values.                                                              | The row appears as "Enabled" in the list.                                                              |

#### BR-9: Blank secret keeps, new secret replaces

| Case   | Type        | Env  | Given                                                        | Steps                                                                                               | Expected                                                                                              |
| ------ | ----------- | ---- | ------------------------------------------------------------ | --------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------- |
| TC-9.1 | positive    | mock | Existing method "Company GitHub"                             | 1. Click Edit. 2. Change Name to "Company GitHub 2". 3. Leave the secret untouched. 4. Click "Save changes". | Dialog closes; the row reads "Company GitHub 2"; its secret still shows "Stored" when Edit is reopened. |
| TC-9.2 | positive    | mock | Existing method                                               | 1. Click Edit. 2. Click "Replace" on the secret. 3. Enter a new value. 4. Click "Save changes".      | The save succeeds and the secret still shows "Stored" with no value visible.                           |
| TC-9.3 | state       | mock | Existing method                                               | 1. Click Edit.                                                                                       | The Slug field is read-only with the help "Set when the method was created. It cannot change."        |

#### BR-10: Disable and enable

| Case    | Type  | Env   | Given                                                          | Steps                                                                                                     | Expected                                                                                  |
| ------- | ----- | ----- | -------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------- |
| TC-10.1 | state | local | Two enabled methods, "E2E OIDC" and another                    | 1. Click "Disable" on "E2E OIDC". 2. Open the login page in a signed-out session.                         | The row shows "Disabled" and its button reads "Enable". The login page has no "Sign in with E2E OIDC" button; the other method's button remains. |
| TC-10.2 | state | local | "E2E OIDC" disabled as in TC-10.1                              | 1. Click "Enable". 2. Open the login page signed out.                                                     | The row shows "Enabled"; the login page shows "Sign in with E2E OIDC".                    |
| TC-10.3 | state | local | A method row                                                    | 1. Click Disable and observe the button while the request runs.                                           | The row's button shows "Working…" while busy, then the new state.                          |

#### BR-11: Remove

| Case    | Type     | Env   | Given                                              | Steps                                                                                                     | Expected                                                                                              |
| ------- | -------- | ----- | -------------------------------------------------- | --------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------- |
| TC-11.1 | positive | local | Two enabled methods; "E2E OIDC" is one            | 1. Click "Remove" on "E2E OIDC". 2. Read the dialog. 3. Click "Remove" in the dialog. 4. Open the login page signed out. | Title "Remove E2E OIDC?"; body "The button leaves the login page and the stored secret is deleted. People who signed in only with it cannot sign in by it again." The row leaves the list; the login page has no button for it. |
| TC-11.2 | negative | local | As above                                           | 1. Click "Remove". 2. Click "Cancel".                                                                      | The dialog closes; the row stays; the login page still has its button.                                 |

#### BR-12: Last enabled method

| Case    | Type     | Env   | Given                                                                  | Steps                                                         | Expected                                                                                                                                                  |
| ------- | -------- | ----- | ---------------------------------------------------------------------- | ------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------- |
| TC-12.1 | negative | local | Dev login off; exactly one enabled method "E2E OIDC" (others disabled or none) | 1. Click "Disable" on it.                           | Banner "Could not disable E2E OIDC", "It is the last enabled method. Enable another one first.", "Request ID: {id}". The row still shows "Enabled". |
| TC-12.2 | negative | local | As above                                                               | 1. Click "Remove", confirm.                                   | Banner "Could not remove E2E OIDC" with the same detail; the row stays; the login page still shows its button.                                          |
| TC-12.3 | boundary | local | Dev login off; two enabled methods                                     | 1. Disable one. 2. Try to disable the other.                  | The first disable succeeds; the second is refused as in TC-12.1.                                                                                         |
| TC-12.4 | boundary | local | Dev login on; one enabled method                                        | 1. Click "Disable".                                           | The disable is not refused (rule applies only while dev login is off). Depends on Q2.                                                                      |

#### BR-13: Name taken

| Case    | Type     | Env  | Given                                           | Steps                                                                                      | Expected                                                                                      |
| ------- | -------- | ---- | ----------------------------------------------- | ------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------- |
| TC-13.1 | negative | mock | A method named "Company GitHub" exists          | 1. Add a GitLab method named "Company GitHub" with valid fields and a free slug.           | The dialog shows "A login method with this name already exists." and stays open; no new row.  |
| TC-13.2 | negative | mock | A method with slug "github" exists              | 1. Add a GitHub method with a new name and slug "github".                                   | A conflict error is shown in the dialog; no new row. Depends on Q1.                           |
| TC-13.3 | boundary | mock | A method named "Company GitHub" exists          | 1. Add a method named "Company GitHub 2".                                                   | It is saved.                                                                                   |

#### BR-14: One button per enabled method

| Case    | Type     | Env  | Given                                                                  | Steps                          | Expected                                                                                             |
| ------- | -------- | ---- | ---------------------------------------------------------------------- | ------------------------------ | ---------------------------------------------------------------------------------------------------- |
| TC-14.1 | positive | mock | Scenario "several": three enabled methods, one disabled                | 1. Open the login page signed out. | Heading "Sign in to Agent Desk"; three buttons "Sign in with {name}", one per enabled method, none for the disabled one. |
| TC-14.2 | boundary | mock | Scenario "one": one enabled method                                      | 1. Open the login page.        | Exactly one button.                                                                                  |

#### BR-15: Methods exist, none enabled

| Case    | Type              | Env  | Given                                       | Steps                       | Expected                                                                                                     |
| ------- | ----------------- | ---- | ------------------------------------------- | --------------------------- | ------------------------------------------------------------------------------------------------------------ |
| TC-15.1 | conditional       | mock | Scenario: methods exist, all disabled, `setupRequired` false | 1. Open the login page. | A Banner "No sign-in method is set up. Ask a platform admin."; no sign-in buttons; no setup entry or setup code prompt. |

#### BR-16: Click goes to provider and returns signed in

| Case    | Type       | Env   | Given                                                                  | Steps                                                                                                              | Expected                                                                                              |
| ------- | ---------- | ----- | ---------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------- |
| TC-16.1 | positive   | local | Generic OIDC method pointing at the fake issuer, enabled; a person with an invitation or platform admin row; signed out | 1. Open a protected page (for example a project URL) and get sent to the login page. 2. Click "Sign in with {name}". 3. Approve at the fake issuer. | The button shows "Signing in…" and the browser goes to the provider; afterwards the person is signed in on the page first requested. |
| TC-16.2 | navigation | local | As above                                                                | 1. Open the login page directly. 2. Click the method button, approve.                                              | The person lands signed in on the default landing page.                                                |

#### BR-17: Existing failure messages

| Case    | Type     | Env   | Given                                                                  | Steps                                                              | Expected                                                                                                                  |
| ------- | -------- | ----- | ---------------------------------------------------------------------- | ------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------- |
| TC-17.1 | negative | local | Method via fake issuer; the issuer's account has no invitation          | 1. Sign in with the method.                                         | The login page shows "No invitation found for your email".                                                                |
| TC-17.2 | negative | local | Fake issuer returns an unverified email                                 | 1. Sign in with the method.                                         | The login page shows the existing "Sign-in failed" message with "Request ID: {id}" (no provider error text).              |
| TC-17.3 | negative | local | Fake issuer returns no email                                            | 1. Sign in with the method.                                         | Same "Sign-in failed" with "Request ID: {id}".                                                                             |
| TC-17.4 | negative | local | The issuer's email already belongs to an account created another way    | 1. Sign in with the method.                                         | "This email already has an Agent Desk account." with "Sign in the way you did before, then add this method from your profile." |

#### BR-18: Loading and error on the login page

| Case    | Type     | Env  | Given                                  | Steps                                         | Expected                                                                                           |
| ------- | -------- | ---- | -------------------------------------- | --------------------------------------------- | -------------------------------------------------------------------------------------------------- |
| TC-18.1 | state    | mock | Scenario where the methods request is slow | 1. Open the login page.                   | Skeleton buttons are shown (loading) until the methods arrive, then the buttons.                    |
| TC-18.2 | negative | mock | Scenario where the methods request fails | 1. Open the login page. 2. Click Retry; the scenario now succeeds. | "Could not load sign-in methods" with Retry; after Retry the method buttons are shown.       |

#### BR-19: Button appears without restart

| Case    | Type     | Env   | Given                                                           | Steps                                                                                 | Expected                                                                                              |
| ------- | -------- | ----- | --------------------------------------------------------------- | ------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------- |
| TC-19.1 | positive | local | Running stack, platform admin; login page open in another tab   | 1. Add an OIDC method named "E2E Live". 2. Reload the login page tab (no stack restart). | The login page shows "Sign in with E2E Live".                                                         |
| TC-19.2 | positive | local | As above                                                         | 1. Click the new button.                                                              | The browser goes to the provider (not an error page).                                                  |

#### BR-20: Not e2e

Not e2e: real GitHub is unavailable offline; proved by api integration with `github-oauth-stub` and db integration (spec ## Testing).

#### BR-21: Not e2e

Not e2e: not a user-visible flow; proved by a config unit test and the `.env.example` check (spec ## Testing).

#### BR-22: Guidance and redirect URL

| Case    | Type     | Env  | Given                                        | Steps                                                           | Expected                                                                                                       |
| ------- | -------- | ---- | -------------------------------------------- | --------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------- |
| TC-22.1 | positive | mock | Add dialog at step 2 for GitHub, slug "github" | 1. Read "Before you start" and "Callback URL".                | Numbered steps are shown; the Callback URL ends with `/auth/callback/github`; a docs link opens in a new tab.   |
| TC-22.2 | state    | mock | As above                                      | 1. Change the Slug to "github-staging".                          | The Callback URL follows the slug and ends with `/auth/callback/github-staging`.                                |
| TC-22.3 | positive | mock | Existing method "Company GitHub", slug "github" | 1. Click Edit.                                                | The same guidance and a Callback URL ending `/auth/callback/github` are shown.                                  |
| TC-22.4 | positive | mock | Add dialog, each of GitLab, Google, Keycloak, OIDC | 1. Select each plugin and Continue.                         | Each shows its own steps and a Callback URL ending in `/auth/callback/<slug>`. Depends on Q3.                  |

#### BR-23: Platform admin who is an org member

| Case    | Type       | Env   | Given                                                          | Steps                                                                                                                    | Expected                                                                                                       |
| ------- | ---------- | ----- | -------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------- |
| TC-23.1 | permission | local | A user who is both platform admin and member of an org         | 1. Open Login methods and add a method. 2. Open the org's project list and members page.                                 | The page and Add work. The org's projects, members and their roles are unchanged.                               |
| TC-23.2 | permission | local | An org member who is not a platform admin, same org            | 1. Try to open `/platform/login-methods`.                                                                                | Forbidden state; no "Login methods" nav entry.                                                                  |

#### BR-24: Audit entries

| Case    | Type     | Env   | Given                                                              | Steps                                                                                                                      | Expected                                                                                                                  |
| ------- | -------- | ----- | ------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------- |
| TC-24.1 | positive | local | Platform admin; add a method named "E2E Audit" with secret value "audit-secret-not-real" | 1. Add, edit the name, disable, enable and remove it (needs a second enabled method). 2. Open the Platform audit page.    | One entry per action (created, updated, disabled, enabled, deleted) for the method. No entry or page text contains "audit-secret-not-real". Depends on Q4. |
| TC-24.2 | negative | local | As above                                                            | 1. Add a method with a rejected (invalid) field.  2. Open the Platform audit page.                                         | No entry for the failed attempt.                                                                                           |

#### BR-25: Redesigned look

| Case    | Type     | Env  | Given                                   | Steps                                                       | Expected                                                                                                          |
| ------- | -------- | ---- | --------------------------------------- | ----------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------- |
| TC-25.1 | positive | mock | Scenario "several"; light theme         | 1. Open the login page.                                     | One centered column with Brand, h1 "Sign in to Agent Desk", the lead "Hand tickets to Claude Code, and watch every run live in its own container.", stacked full-width buttons and the privacy line; no sidebar; no "Proof of concept." footer; no sample pane. |
| TC-25.2 | state    | mock | As above, dark theme                    | 1. Open the login page.                                     | The same content is readable in dark; no accessibility violation (axe) reported.                                  |
| TC-25.3 | boundary | mock | As above, phone width                   | 1. Open the login page at phone width.                      | No horizontal scroll; the buttons stack and stay fully visible.                                                    |

#### BR-26: Setup entry

| Case    | Type        | Env  | Given                                              | Steps                                                                      | Expected                                                                                                                                     |
| ------- | ----------- | ---- | -------------------------------------------------- | -------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------- |
| TC-26.1 | conditional | mock | Scenario `first-run` (no method row)               | 1. Open the login page.                                                    | h1 "Set up how people sign in", the lead "No sign-in method exists yet. Create the first one with the setup code from your operator.", a "Setup code" field with the kubectl and node commands in its help, and no method buttons. |
| TC-26.2 | positive    | mock | As above                                           | 1. Enter "test-setup-code-not-real". 2. Click "Continue".                  | "Checking…" while it runs, then the plugin picker lists the five plugins.                                                                    |
| TC-26.3 | positive    | mock | As above, code accepted                            | 1. Pick GitHub and Continue.                                               | Guidance with callback URL and the GitHub fields are shown, with "Back" to the picker.                                                       |
| TC-26.4 | conditional | mock | Scenario with methods present, `setupRequired` false | 1. Open the login page.                                                  | No setup entry or setup code field.                                                                                                           |
| TC-26.5 | state       | mock | Scenario `first-run`, plugin list fails            | 1. Enter the right code, Continue. 2. Click Retry.                          | An error with Retry appears; Retry reloads the list. When no plugin exists, "No login plugins are available." shows.                         |

#### BR-27: Setup creates the first method

| Case    | Type     | Env  | Given                                  | Steps                                                                                                                        | Expected                                                                                                                                                                         |
| ------- | -------- | ---- | -------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| TC-27.1 | positive | mock | Scenario `first-run`                   | 1. Enter the code, Continue. 2. Pick GitHub, Continue. 3. Fill Name "First GitHub", client id, client secret. 4. Click "Add login method" (shows "Adding…"). | Banner "Sign-in is ready" with "Sign in with an invited or platform admin email." and a primary "Sign in with First GitHub" button.                                                  |
| TC-27.2 | state    | mock | After TC-27.1                          | 1. Reload the login page.                                                                                                     | The page shows the button "Sign in with First GitHub" and no setup entry.                                                                                                        |

#### BR-28: Setup closed once any row exists

| Case    | Type     | Env   | Given                                                   | Steps                                                                                                    | Expected                                                                                     |
| ------- | -------- | ----- | ------------------------------------------------------- | -------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------- |
| TC-28.1 | negative | local | Stack seeded with enabled dev methods                   | 1. Open the login page signed out.                                                                        | Method buttons are shown; no setup entry.                                                     |
| TC-28.2 | negative | local | As above                                                 | 1. Send `POST /api/login-setup/login-methods` with a header `x-setup-code` of any value and a valid body.   | The API answers 404; no method is created.                                                    |
| TC-28.3 | negative | local | As above, one method disabled and none enabled (dev login on) | 1. Send `GET /api/login-setup/login-plugins` with a header `x-setup-code`.                          | The API answers 404. The login page shows the BR-15 message, not the setup entry.            |
| TC-28.4 | negative | mock  | Scenario: setup panel open and the code step was passed, then the server answers 404 (a method now exists) | 1. Click "Continue".                                          | Banner "Setup is closed." with "Sign in, or ask a platform admin."; the page refetches methods and shows the buttons. |

#### BR-29: Invalid field in setup

| Case    | Type     | Env  | Given                                              | Steps                                                                        | Expected                                                                                                          |
| ------- | -------- | ---- | -------------------------------------------------- | ---------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------- |
| TC-29.1 | negative | mock | Scenario `first-run`, code accepted, GitHub fields | 1. Leave client id empty. 2. Click "Add login method".                       | "Client id is required." style error on that field ("{label} is required."); nothing is created; the setup panel stays. |
| TC-29.2 | state    | mock | As above                                           | 1. Fix the field. 2. Click "Add login method" again.                          | It succeeds with no need to re-enter the code (the code is still valid).                                          |
| TC-29.3 | negative | mock | As above, OIDC with issuer using http              | 1. Fill the others. 2. Click "Add login method".                              | The issuer field shows an error as in BR-7; nothing created. Depends on Q1.                                       |

#### BR-30: Missing or wrong setup code

| Case    | Type     | Env  | Given                                  | Steps                                                                | Expected                                                                                                    |
| ------- | -------- | ---- | -------------------------------------- | -------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------- |
| TC-30.1 | negative | mock | Scenario `first-run`                   | 1. Enter "wrong-code". 2. Click "Continue".                          | Field error "That setup code is not right."; no plugin picker, no plugin names, no hint.                    |
| TC-30.2 | negative | mock | As above                               | 1. Leave the code empty. 2. Click "Continue".                        | The same refusal ("That setup code is not right." or a required message); nothing revealed. Depends on Q5.   |
| TC-30.3 | state    | mock | After TC-30.1                          | 1. Enter "test-setup-code-not-real". 2. Click "Continue".            | The picker is shown (a wrong try does not lock the panel).                                                    |
| TC-30.4 | negative | mock | Scenario `first-run`                   | 1. Reload the page after a wrong code.                               | The code field is empty again (code kept in memory only, not in URL or storage).                              |

#### BR-31: Not e2e

Not e2e: concurrency is not driven through a browser; proved by api integration (spec ## Testing).

#### BR-32: Not e2e

Not e2e: the setup audit row is proved by api integration (spec ## Testing).

#### BR-33: Code stops working after success

| Case    | Type  | Env  | Given                                      | Steps                                                                                          | Expected                                                                                                        |
| ------- | ----- | ---- | ------------------------------------------ | ---------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------- |
| TC-33.1 | state | mock | Scenario `first-run`, setup completed once | 1. Reopen the login page. 2. Try the setup again with "test-setup-code-not-real" (open the panel if shown). | No setup entry is shown; any setup call answers closed (404, "Setup is closed."), and no second method appears. |
| TC-33.2 | state | mock | As above                                   | 1. Read the login page.                                                                         | Exactly one button, for the created method, enabled.                                                            |

#### BR-35: Not e2e

Not e2e: restart is not driven through a browser; proved by unit and api integration (spec ## Testing).

### Open questions

- Q1 (BR-7, TC-7.3, TC-7.4, TC-13.2, TC-29.3): the spec words only the required error ("{label} is required.") and the name conflict; the messages for an invalid issuer, an invalid slug and a slug conflict are unstated. Until answered, the cases assert that the named field shows an error and nothing is saved.
- Q2 (BR-12, TC-12.1 to TC-12.4): the local stack is seeded with dev methods and dev login on, while the refusal applies only with dev login off. The spec does not say how the local e2e runs with dev login off. Until answered, the cases assert the refusal under the stated precondition "dev login off".
- Q3 (BR-22, TC-22.4): the real guidance steps and docs links per plugin are placeholders in the stories and live in each manifest; the cases assert only that steps and a callback URL ending `/auth/callback/<slug>` are shown. The origin of the callback URL is also unstated.
- Q4 (BR-24, TC-24.1): the Platform audit page's labels for `login_method.*` entries and how its rows are read are not stated. Until answered, the case asserts one entry per action naming the method and no secret value.
- Q5 (BR-30, TC-30.2): whether an empty setup code is blocked in the form or sent and refused with 403 is unstated. Until answered, the case asserts the person is refused and nothing is revealed.
- Q6 (BR-16, TC-16.1): how e2e approves at the fake issuer is a test-environment detail not in the spec; no product assertion depends on it.
