<!-- dev-plan: kind=spec id=jira-connector-parity rev=2 hash=d0f1d43853f6 source=issue#498 -->
# Jira connector parity design

Status: draft. Sensitive paths: webhooks (Jira signature check, `plugins/jira/src/webhook.ts`), secrets/tokens (Jira credential handling in `connect.ts` and `client.ts`); `review:sensitive` applies. No auth, RLS, migration, terminal or run Job/runner change.
Source: issue #498

## Summary

The Jira connector plugin does not follow the connector workflow Trello implements and falls short of Jira Cloud practice. This change brings Jira in line where Jira allows it: field-level connect errors and guidance, scoped API tokens, polling that loses no comment, documented rate-limit handling, and tests at Trello's depth.
The Jira webhook stays set up by hand (the admin pastes values into Jira); the difference from Trello is a documented decision in ADR-0106 and the runbook. OAuth 2.0 (3LO) is not built. Everything lives in `plugins/jira`, the web mock fixture and the docs; no contract, schema or route changes.

## Business rules

Confirmed by the human at planning time.

### Goal

A Jira admin connects a project to Jira Cloud with clear guidance and field-level errors, chooses webhook or polling afterwards, and no comment is lost by polling.

### Actors

| Actor                          | May do                                                                                                                        |
| ------------------------------ | ----------------------------------------------------------------------------------------------------------------------------- |
| Project admin (`connection:create`, project level) | Connects Jira, configures the manual webhook, sets the trigger mode (ADR-0104, ADR-0105, ADR-0106).                   |
| Project member, viewer         | See connection health and trigger mode only.                                                                                  |
| Jira commenter                 | An outside party, mapped through provider users; their comment can start a run.                                               |
| Jira (Atlassian)               | An outside party: sends signed webhook deliveries.                                                                            |

### Rules

Surface: UI (the connect dialog, the Configure webhook dialog and the connection row are the outermost surface; the webhook intake and polling effects reach it through health, mode and runs).

| Id    | Category           | Rule                                                                                                                                                                                                    |
| ----- | ------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| BR-1  | conditional-display | When an admin opens Connect or Reconnect for Jira, they see for Jira site, Account email and API token a help line saying where to find it, and a link to create an API token.                          |
| BR-2  | conditional-display | When the admin opens the API token field, the help says a scoped token is accepted and what scopes read and comment need.                                                                              |
| BR-3  | validation          | When site, email or token is empty, the admin sees a field error on that field and nothing is saved.                                                                                                   |
| BR-4  | validation          | When the site is not an Atlassian Cloud address (wrong host, a path or a port), the admin sees an error on the Jira site field and nothing is saved.                                                   |
| BR-5  | feedback-state      | When Jira refuses the email or token (401), nothing is saved and the dialog shows the error on the API token field.                                                                                    |
| BR-6  | feedback-state      | When Jira answers 403 or a CAPTCHA lockout on Connect, nothing is saved and the dialog shows a banner for the whole form saying the account lacks permission or is locked and to sign in to Jira once; no field message and never "token refused". |
| BR-7  | feedback-state      | When Jira does not answer on Connect, the dialog says so, not "refused".                                                                                                                               |
| BR-8  | state-transition    | When valid values are submitted, the connection is Working, the Jira projects are pickable, and no webhook is created or mode chosen. Same for a scoped token.                                         |
| BR-9  | state-transition    | When a working connection later gets a 403, a CAPTCHA lockout or a 503, it shows Unavailable while it lasts and returns to Working when Jira answers again; only a 401 shows Needs reconnect.                                                                            |
| BR-10 | conditional-display | When Configure webhook opens for Jira, the dialog shows the Webhook URL with copy, the event to select (comment created), a JQL filter hint, and the secret field with Generate and Copy.              |
| BR-11 | state-transition    | When the admin saves a secret, the connection is ready, Webhook becomes selectable and the mode stays Polling; before that Webhook cannot be selected.                                                 |
| BR-12 | side-effect         | On a Webhook board, a delivery signed with the connection's secret starts a run; a wrong or missing signature starts none.                                                                             |
| BR-13 | side-effect         | On a Polling board, a comment made after the last poll starts a run, including a comment older than the cursor on an issue updated since, and one beyond the first 50 results.                        |
| BR-14 | side-effect         | When the same comment is seen twice (poll overlap, or webhook plus poll), only one run starts.                                                                                                         |
| BR-15 | feedback-state      | When Jira rate-limits (429, or 503 with Retry-After), polling pauses until the time Jira named and then resumes without losing comments.                                                               |
| BR-16 | permission          | Without `connection:create` there is no Connect, Reconnect or Configure webhook item and the calls answer 403; another org or project answers 404.                                                    |
| BR-17 | state-transition    | When a reconnect succeeds, the webhook secret and the mode are kept.                                                                                                                                   |
| BR-18 | side-effect         | When the connection is disconnected, it is removed even if Jira is unreachable; the Disconnect text says to delete the webhook in Jira.                                                                |

### Not observable

- Removal of the unused OAuth leftovers (gap 8): no user can see it; covered by BR-8 (connect still works with the plugin's config schema empty).
- Removal of the deprecated `registerWebhookTarget` from Jira (gap 2): no user can see it; covered by BR-8 (connect creates no webhook).
- Manifest contract version 2.0.0 to 2.4.0 (gap 7): accepted by the host registry; covered by BR-8.
- Docs and ADRs matching the code (R8): reviewed, not observable at the surface.

### States

- Connection health keeps its existing three-value contract enum; a runtime 401 is the only move to revoked/needs reconnect (BR-9).
- A 403, a CAPTCHA lockout or a 5xx never moves a connection to needs reconnect; at runtime it shows Unavailable while it lasts and returns to Working when Jira answers again (BR-9).
- Polling pauses with reason `rate_limited` (existing `poll.activity.ts` behaviour) for BR-15.
- Webhook mode is refused until the webhook is configured (BR-11), as ADR-0106 states today. A successful reconnect keeps the secret and the mode (BR-17).

### Limits and validation

- `site`: `https://<name>.atlassian.net`, no path or port (existing `parseSite`).
- `email`, `apiToken`: required; the token is a secret and is cleared on failure.
- Polling page size 50 (existing). Trigger intervals 300/600/900/1800 s (existing, ADR-0106).
- Poll overlap: 5 minutes on the `updated` cursor (Jira's `updated` JQL has minute precision).
- Agent call: poll reads at most 10 pages of 50 issues per poll (reuses the existing `MAX_PAGES = 10` and page size 50 in `board.ts`).
- Agent call: Retry-After jitter is a random 0 to 10% of the named wait, at most 10 seconds, never shortening the wait (no jitter exists in the code today; small, bounded).

### Edge cases

- A comment inside the overlap window is read twice but delivered once (BR-14; dedup by delivery id `poll-<id>` and the runs unique key (project, trigger comment id), ADR-0106).
- When the page cap is hit, the cursor stays at the last fully read issue, so the rest is read on the next poll.
- A webhook deleted in Jira makes the webhook not ready and the connection shows Switch to polling (follows Trello BR-13/35).
- A reconnect with new credentials keeps the webhook secret and the mode; Jira is manual, so no provider call is made and the managed "removes the webhook" note does not show (BR-17).
- Existing Jira connections with a hand-made webhook keep working unchanged.

### Tenancy and permission

No new route and no new permission. Existing routes keep their `routeAccess` entries and the ADR-0104 guard order; the project admin holds `connection:create` at project level. Org-level access never comes from a project grant. Tenant data touched: the project's connection record, its secrets (credential and webhook secret, by name in SecretStore) and its poll cursor.

### Lifecycle, compatibility and side effects

- Connect stores credentials only (BR-8); the webhook secret is the admin-typed or generated value stored through the existing webhook-configuration PUT (ADR-0106 manual setup).
- No schema change, no backfill; existing Jira connections and their manual hooks keep working.
- The Jira manifest moves to contract version 2.4.0 (additive within major 2, ADR-0105).
- ADR-0105, ADR-0106 and `docs/runbooks/connect-jira.md` are rewritten in place so they state the final behaviour.

### Out of scope

Only what the requirement states: no solution design beyond the follow-up analysis. The human decided: no OAuth 2.0 (3LO); no managed Jira webhook. Agent call: moving tickets and Jira Data Center/Server stay out (business: no requirement R-item asks for them; they are "decide whether" items).

## Architecture

Confirmed by the human at planning time.

### Overview

```mermaid
flowchart LR
    Admin["Admin (apps/web)"] -->|"connect form, Configure webhook"| API["Connections and webhook-configuration routes (apps/api)"]
    API -->|"connect(), webhook secret"| Jira["Jira plugin (plugins/jira)"]
    Jira -->|"REST, gateway for scoped tokens"| Atlassian["Jira Cloud"]
    Atlassian -->|"signed comment webhook"| API
    Worker["Poll activity (apps/worker)"] -->|"pollEvents"| Jira
    Jira -->|"events"| Core["processTicketEvent (packages/core)"]
    classDef changed fill:#fde68a,stroke:#b45309
    class Jira changed
```

Everything changes in `plugins/jira` (ADR-0105), plus the web mock fixture and docs. No change in `packages/core`, `packages/db`, `packages/contracts`, `apps/*` or `packages/plugin-sdk`. The worker poll flow is unchanged; a Jira `rate_limited` with `retryAfter` reaches `poll.activity.ts` as today.

### Data model

Migration: No schema change. No backfill; existing Jira connections and their hand-made hooks keep working.

RLS: unchanged.

### API

No new or changed endpoint. The existing routes are used as they are:

| Method | Path                                                                 | Who may call it                              | Request                         | Response                      | Contract                  |
| ------ | -------------------------------------------------------------------- | -------------------------------------------- | ------------------------------- | ----------------------------- | ------------------------- |
| GET    | `/api/projects/:projectId/connections/:connectionId/webhook-configuration` | project admin (`connection:create`, project) | none                            | setup values, configured flag | `routes.*` unchanged      |
| PUT    | `/api/projects/:projectId/connections/:connectionId/webhook-configuration` | project admin (`connection:create`, project) | admin-typed or generated secret | configuration status          | `routes.*` unchanged      |

The PUT stores the admin-typed secret (ADR-0106 manual setup). No new permission or `routeAccess` entry. Webhook intake keeps the `X-Hub-Signature` `sha256=` constant-time check before any side effect.

Naming: every path follows `docs/conventions/backend.md` §12 (the existing paths are kept as they are).

### Folder structure

Every line of the architecture area's `FILES:` field (A add, M modify, D delete):

```text
plugins/jira/
├── src/
│   ├── manifest.ts            # M  contractVersion 2.4.0; field help, link, messages; messages.refused; webhookSetup steps and JQL hint; webhookTip; docsUrl
│   ├── connect.ts             # M  field errors, site/gateway resolution, registerWebhookTarget removed
│   ├── client.ts              # M  failure mapping (401, 403, CAPTCHA, 429, 503 Retry-After + jitter), Bearer branch removed, tenant_info call
│   ├── board.ts               # M  overlap, nextPageToken pagination, comment filter
│   └── config.ts              # M  comment only
└── test/
    ├── connect.test.ts        # M  deprecated-path tests removed, title fixed, new cases
    ├── board.test.ts          # M  new cases
    ├── webhook.test.ts        # M  new cases
    ├── contract.test.ts       # M  new cases
    └── fixtures/
        ├── search.page1.json  # A
        ├── search.page2.json  # A
        ├── tenant_info.json   # A
        ├── myself.403.json    # A
        ├── rate_limited.503.json # A
        ├── README.md          # M
        └── oauth.token.json   # D
packages/core/
└── test/providers/registry.test.ts # M  Jira manifest accepted at 2.4.0 (if not already covered)
apps/api/
└── test/
    ├── webhooks.int.test.ts            # M  Jira stand-in at the guarded fetch
    ├── connections.int.test.ts         # M  Jira stand-in at the guarded fetch
    └── webhook-configuration.int.test.ts # M  Jira stand-in at the guarded fetch
apps/web/
├── src/
│   ├── mocks/dto/providers.ts          # M  Jira fixture matches the manifest
│   ├── components/ConnectDialog.stories.tsx       # M
│   ├── components/WebhookConfigDialog.stories.tsx # M
│   └── screens/connections.stories.tsx            # M
└── e2e/
    ├── mock/jira-connect.spec.ts       # A  Jira connect, refusal banner, manual webhook dialog
    └── local/                          # M  role-based connect → webhook → polling (extend an existing spec after a grep, else add one)
docs/
├── adr/0105-provider-plugins-and-connections.md # M
├── adr/0106-ticket-intake-and-triggers.md       # M
└── runbooks/connect-jira.md                     # M
```

### Third-party libraries

| Library      | New or existing | Used for                 | Approval |
| ------------ | --------------- | ------------------------ | -------- |
| `node:crypto`, `zod` | existing | signature check, parsing | existing |

### Services and integrations

| Service                                      | New or existing | How it is used                                                                                              |
| -------------------------------------------- | --------------- | ----------------------------------------------------------------------------------------------------------- |
| Jira Cloud REST (`/rest/api/3/...`)          | existing        | connect probe, search, comments                                                                              |
| `GET https://<site>/_edge/tenant_info`       | new             | unauthenticated, site pinned by `parseSite`, guarded fetch; returns the cloud id for scoped tokens (response shape unverified, see OPEN) |
| `https://api.atlassian.com/ex/jira/<cloudId>` | new use         | gateway the scoped token connects through; stored as `config.apiBase`                                        |

### Configuration

No config change. The manifest `contractVersion` moves from 2.0.0 to 2.4.0 (current; additive within major 2, ADR-0105).

### Other decisions

- Secrets: the credential `{email, apiToken}` and the admin-typed webhook secret live in SecretStore only; no secret in errors, logs or responses. No generated secret at connect (manual flow; the difference is documented, R9).
- Failure mapping (Agent call: the area file's mapping, adopted as written): connect 401 → conflict `setup_field_invalid` on `apiToken` (message: check email and token; Jira does not say which); site not `.atlassian.net` or 404/unreachable → field `site`; 403 or CAPTCHA at connect → conflict without a field (generic refused banner, `messages.refused` covers CAPTCHA wording), never reauth. Runtime 401 → reauth (revoked); runtime 403 → unavailable (not revoked); 429 and 503 with `Retry-After` → rate_limited with that wait plus bounded jitter (injected random for tests); other 5xx → unavailable.
- Scoped token (Agent call: connect tries the site first; on 401/403 resolves the cloud id and tries the gateway; stores whichever works as `config.apiBase`; `cloudApiBase`/`validApiBase` are kept).
- Polling (Agent call: overlap 5 minutes because JQL `updated` has minute precision; page cap kept; keep a comment if its `created` is at or after the overlapped cursor; dedupe by `poll-<id>` and the runs unique key).
- Signature (Agent call: no change, only `sha256=` is documented; pinned by a test).
- Deletions: `registerWebhookTarget` from Jira `connect.ts` (stays in the SDK type), the Bearer/`token` branch in `client.ts`, the OAuth note in `config.ts`, the `oauth.token.json` fixture.
- Sensitive paths: webhooks, secrets/tokens (plugin and connection code) → `review:sensitive`. No new ADR; ADR-0105, ADR-0106 and the runbook are rewritten in place.

## UI and Storybook

Screens and components this changes: none in code. `ConnectDialog`, `WebhookConfigDialog`, `ConnectionRow` and `TriggerModeSetting` are reused as they are; Jira's guidance reaches them through the plugin manifest data (Follows: `frontend.md` §1, §2). Jira states to cover in stories: connect with field help and link, per-field refusal on `site` and `apiToken`, refused banner, Configure webhook in its existing manual form (values to copy including the JQL hint, secret generate/paste, saved note), Jira row Working / Needs reconnect / Unavailable, Webhook not ready tip (the tip is data in the fixture and is not drawn in the next stories). No new health value and no new UI state; a 403 or CAPTCHA at connect is a whole-form banner with no field message, and a 403, lockout or 503 while running shows as Unavailable ("did not answer, will check again"). No new field for scoped tokens (site URL only). No OAuth redirect method. No managed webhook states for Jira. Existing Trello managed stories are untouched.

User flows:

1. Connect: open the connector, fill `site`, `email`, `apiToken` (each with help and a link), press Connect → success shows Working; a refused field shows its message on the field; a whole refusal shows the refused banner; unreachable shows the "did not answer" banner.
2. Webhook (manual): row menu "Configure webhook" → copy URL, event "Comment created" and the JQL hint into Jira, generate or paste the secret, save → Webhook becomes selectable.
3. Trigger mode: choose Webhook or Polling; Webhook is refused until configured. Only project admins can connect, reconnect or configure (`canManage`); others see the read-only mode (ADR-0104). The API is the authority.

Copy: Jira manifest copy follows Trello's style: per-field help and link, `messages.invalid`, `messages.refused {title, body}`, `webhookSetup.values` (URL shown by the host, Events "Comment created", JQL hint `project = <KEY>`), `webhookTip` (who may create webhooks, and that it is set up by hand), `messages.refused` (the account lacks permission or is locked; sign in to Jira once, then try again), and the Disconnect text (delete the webhook in Jira). The Reconnect dialog shows no "removes the webhook" note for Jira (that note shows only for managed providers). No Jira word in web code (`provider-agnostic.test.ts`); the text is data. The exact wording is set at implementation from Trello's style.

Drawn in the next stories (approved by the human, no change asked), from the Jira provider fixture in `apps/web/design/next-stories/jira-connector-parity/src/mocks/dto/providers.ts`:

- Connect form (method "API token", description "Agent Desk acts as the account that owns the token."). Field keys and labels: `site` "Jira site" (url, example `https://your-team.atlassian.net`), `email` "Account email" (text, example `you@example.com`), `apiToken` "API token" (secret).
- Help lines: site "The address you open Jira at, like https://your-team.atlassian.net. No path."; email "The email of the Atlassian account that owns the token."; apiToken "Create it in your Atlassian account. A scoped token works too: it needs read:jira-work and write:jira-work (read issues and add comments)." with the link "Create an API token" (`https://id.atlassian.com/manage-profile/security/api-tokens`).
- Field messages: required: site "Enter your Jira site address.", email "Enter the account email.", apiToken "Enter the API token."; invalid: site "Enter your Atlassian Cloud address, like https://your-team.atlassian.net, with no path or port.", apiToken "Jira refused the email or token. Check both; Jira does not say which one is wrong."
- Refused banner (`messages.refused`): title "Jira would not let this account in", body "The account lacks permission or is locked. Sign in to Jira once in a browser, then try again." Unreachable shows the existing "did not answer" banner.
- Configure webhook: Webhook URL (from the host) plus values "Events: Comment created" and "JQL filter (optional): project = <KEY>", four steps (open Settings > System > WebHooks or the project's automation and create a webhook; paste the URL and tick only Comment created; optionally narrow with the JQL filter using the project key; paste the secret into Secret, save in Jira, then select Save here), secret with Generate and Copy (`usesSecret` true), `webhookTip` "Creating a webhook in Jira needs the Administer Jira permission. Agent Desk cannot create it for you: you set it up by hand with Configure webhook.", and a docs link to the Jira runbook.

Next stories: `apps/web/design/next-stories/jira-connector-parity/`: ConnectDialog#JiraHelpAndLink, ConnectDialog#JiraRefusedApiToken, ConnectDialog#JiraRefusedBanner, ConnectDialog#JiraUnreachable, ConnectDialog#JiraReconnectNoNote, ConnectDialog#FieldErrors (changed: Jira site, email and token empty or invalid), WebhookConfigDialog#Jira, WebhookConfigDialog#JiraSaved, Connections#ProjectConnectionsJiraWorking, Connections#ProjectConnectionsJiraUnavailable, Connections#ProjectConnectionsJiraNeedsReconnect, Connections#ProjectConnectionsJiraConnectHelp, Connections#ProjectConnectionsJiraConnectRefusedField, Connections#ProjectConnectionsJiraConnectRefusedBanner, Connections#ProjectConnectionsJiraConnectUnreachable, Connections#ProjectConnectionsJiraWebhook, Connections#ProjectConnectionsJiraWebhookLoading, Connections#ProjectConnectionsJiraWebhookError. They show: Jira row Working with Configure webhook in the row menu, Unavailable ("did not answer, will check again") and Needs reconnect; the Jira connect dialog with help and link, a refusal on the API token field (401, secret cleared), the whole-form refused banner (403 or lockout), the did-not-answer banner, and Reconnect with no "removes the webhook" note even with a webhook saved; the manual Configure webhook dialog in default, secret-saved (saved note, masked secret), loading and failed-to-load states. Not drawn: the webhook-not-ready tip (`webhookTip` is data in the fixture only; no story shows it).

**Blocker: stories first.** The plan's first task promotes the next stories into `apps/web/src`; before it is done, no task that implements this UI in `apps/web/src/{app,features}` or wires it to data starts. No UI implementation work begins until that is done.

## Testing

Confirmed by the human at planning time.

| Rule  | Behaviour                                                                 | Layer                  | Where the test lives                                                                                                                              | E2E env     |
| ----- | ------------------------------------------------------------------------- | ---------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------- | ----------- |
| BR-1  | Help line and link on site, email, token                                  | unit, e2e              | `plugins/jira/test/contract.test.ts` (manifest as data); `apps/web/e2e/mock/jira-connect.spec.ts`                                                  | mock        |
| BR-2  | Scoped-token help and scopes                                              | unit, e2e              | `plugins/jira/test/contract.test.ts`; `apps/web/e2e/mock/jira-connect.spec.ts`                                                                     | mock        |
| BR-3  | Empty fields → field error, nothing saved                                 | unit, e2e              | `plugins/jira/test/connect.test.ts`; `apps/web/e2e/mock/jira-connect.spec.ts`                                                                      | mock        |
| BR-4  | Non-Atlassian site → site field error (existing test kept)                | unit, e2e              | `plugins/jira/test/connect.test.ts`; `apps/web/e2e/mock/jira-connect.spec.ts`                                                                      | mock        |
| BR-5  | 401 → field `apiToken`                                                    | unit, e2e              | `plugins/jira/test/connect.test.ts`; `apps/web/e2e/mock/jira-connect.spec.ts`                                                                      | mock        |
| BR-6  | 403 or CAPTCHA (`X-Seraph-LoginReason`) → conflict with no field, saves nothing; `messages.refused` is data; banner shown, no field message, no connection added, token field cleared | unit, e2e | `plugins/jira/test/connect.test.ts` ("a 403 on /myself is a conflict with no field and saves nothing", CAPTCHA case); `contract.test.ts`; `apps/web/e2e/mock/jira-connect.spec.ts` | mock |
| BR-7  | No answer → "did not answer", not refused                                 | unit, e2e              | `plugins/jira/test/connect.test.ts`; `apps/web/e2e/mock/jira-connect.spec.ts`                                                                      | mock        |
| BR-8  | Connect creates no webhook, projects pickable, scoped token via `tenant_info` and gateway; Working row; connect → Polling default | unit, e2e | `plugins/jira/test/connect.test.ts`, `board.test.ts`, `contract.test.ts` (2.4.0, no `registerWebhookTarget`); `apps/web/e2e/mock/jira-connect.spec.ts`; local e2e on the fake provider | mock, local |
| BR-9  | Runtime 403, CAPTCHA or 503 → Unavailable, back to Working when Jira answers; only 401 → Needs reconnect     | unit                   | `plugins/jira/test/connect.test.ts`, `board.test.ts` (client failure mapping)                                                                      | —           |
| BR-10 | Manual dialog values (URL, event, JQL hint, secret Generate/Copy); GET never returns the secret | unit, integration, e2e | `plugins/jira/test/contract.test.ts`; `apps/api/test/webhook-configuration.int.test.ts` (provider jira); `apps/web/e2e/mock/jira-connect.spec.ts` | mock |
| BR-11 | Save secret → ready, Webhook selectable, mode stays Polling; before that `400 webhook_not_configured` | integration, e2e | `apps/api/test/webhook-configuration.int.test.ts` (existing generic cases plus one jira case); local role-based e2e on the fake provider's manual webhook | local |
| BR-12 | Signed delivery starts a run; wrong or missing signature none (only `sha256=`) | unit, integration | `plugins/jira/test/webhook.test.ts`; `apps/api/test/webhooks.int.test.ts` (small Jira stand-in); the fake provider's signed-delivery path is covered by existing local e2e | local (fake provider) |
| BR-13 | Polling: comment after last poll, older than cursor on an updated issue, beyond first 50 | unit | `plugins/jira/test/board.test.ts` (recorded `search.page1`/`search.page2`)                                                                         | —           |
| BR-14 | Same comment seen twice → one run (`poll-<id>` stable)                    | unit, integration      | `plugins/jira/test/board.test.ts`; existing API dedupe cases on (project, trigger comment id)                                                       | —           |
| BR-15 | 429/503 Retry-After pauses polling until the named time, then resumes     | unit                   | `plugins/jira/test/board.test.ts` (client tests, injected clock and random, bounded jitter); worker poll activity already handles `rate_limited`     | —           |
| BR-16 | No Connect/Reconnect/Configure webhook item and 403 without `connection:create`; other project/org 404; role-based connect → webhook → polling | integration, e2e | `apps/api/test/webhook-configuration.int.test.ts` (matrix run once for jira); local e2e on the fake provider's manual webhook (`configureFakeWebhook`): admin connects, saves the secret, switches to Webhook, falls back to Polling; member and viewer 403, other-project admin 404; mock e2e `canManage` hiding. Grep `e2e/local` (`connections.spec.ts`, `rbac-*.spec.ts`, `connection-health.spec.ts`) first and extend an equivalent | mock, local |
| BR-17 | Reconnect keeps the secret and the mode; no provider call                 | integration, unit, e2e | `apps/api/test/webhook-configuration.int.test.ts` (next to "reconnect keeps the configuration…", provider jira: Webhook mode, saved secret, ready flag unchanged); `plugins/jira/test/connect.test.ts` (sends only the `/myself` probe); the local role-based spec ends with an admin reconnect and asserts mode and ready unchanged; mock e2e: no "removes the webhook" note | mock, local |
| BR-18 | Disconnect succeeds when Jira is unreachable; text says to delete the webhook in Jira | integration, e2e | `apps/api/test/connections.int.test.ts` (existing disconnect case, jira variant, no provider call); `apps/web/e2e/mock/jira-connect.spec.ts`          | mock        |

Also pinned (no BR): `packages/core/test/providers/registry.test.ts` accepts the jira manifest at 2.4.0 (rule `—`, unit); the OAuth leftovers are gone (no Bearer/refresh path, empty config schema, `oauth.token.json` deleted) in `plugins/jira/test/connect.test.ts` (rule `—`, unit); the connect.test.ts title at :233 that contradicts ADR-0105 is removed with the code.

Bug-fix failing tests, written first (testing.md §6): connect "a 403 on /myself is not reauth"; poll "a comment created before the cursor on a newly updated issue is delivered"; poll "a second search page is read"; poll "a cursor overlap does not deliver the same comment twice"; client "503 with Retry-After waits that long"; client "a CAPTCHA lockout is not reauth"; connect "a scoped token connects through the gateway".

### Not provable by e2e

- BR-9, BR-13, BR-14, BR-15 (runtime failure mapping, polling overlap, pagination, dedup, Retry-After and jitter): they need an Atlassian outage state, search lag or a timer; local e2e runs fake plugins only and tests never reach Atlassian. Proved at unit level (and API integration for dedup) with `recordedTransport`, a fake clock and an injected random.
- BR-12 for Jira: unit and integration with a stand-in (no local e2e path to Jira).
- R8 docs matching the code: no test; review verifies each doc claim against the code.
- Agent call: Jira-specific rules are proved by mock e2e (UI) and API integration with a stand-in; the generic host flow runs in local e2e on the fake provider (testing area: local e2e cannot reach Atlassian).

### Fakes and fixtures

- Existing: `recordedTransport` from `@agentdesk/plugin-sdk/testkit`, fake-board, the Trello-style undici stand-in pattern (`webhooks.int.test.ts:16-70`), MSW, `configureFakeWebhook`.
- New: Jira stand-in at the guarded fetch in `webhooks.int.test.ts` (kept small; if it proves nothing beyond the plugin unit tests it is dropped and the PR says so); the plugin fixtures listed in the folder tree (invented values in the `test-token-not-real` style, one README row each); the updated `jira` entry in `apps/web/src/mocks/dto/providers.ts`, parsed by contracts schemas (`mocks/msw/contract.test.ts`).
- Removed: `oauth.token.json`.

### Security tests

- Webhook signature wrong, other method or missing is rejected before any side effect (plugin and intake route, BR-13).
- The secret never appears in a thrown error, log or response (mirror Trello "never puts the key or token in a thrown error").
- SSRF refusal of the site URL and JQL project key validation from untrusted `boardPath` stay unchanged and tested.
- No new route, so no new access matrix; the existing manual webhook-configuration role and tenant matrix (allowed, 403, 404 cross-project, 404 cross-org) runs once for provider jira through the real guard and `withOrg`, plus the role-based local e2e (BR-14).

### Coverage risks

Sensitive groups `webhooks` and `secrets-tokens` (Jira `webhook.ts`, `connect.ts`, `client.ts`) must stay at their floors (90/85). Deleting `registerWebhookTarget` with its tests is neutral. Each new retry, backoff and cloud-id branch needs a unit case; patch coverage at or above 80%. No threshold or baseline is lowered; the baseline is raised with `--update` in the PR. Determinism: injected now and random, fake timers, ordered recorded exchanges, `e2e-<rand>` handles in local e2e.

## Agent calls

- Agent call: ticket moving and Jira Data Center/Server are out of scope (business: no requirement item asks for them).
- Agent call: a 403 or CAPTCHA is never reauth; at connect it is a whole-form banner (the human chose this, BR-6), at runtime it shows Unavailable while it lasts and returns to Working when Jira answers again (BR-9) (business: R3 says a permission problem is not a revoked credential).
- Agent call: poll reads at most 10 pages of 50 issues (existing `MAX_PAGES` and page size) and Retry-After jitter is 0 to 10% of the wait, at most 10 s (architecture: the spec fixes the numbers).
- Agent call: poll overlap on the `updated` cursor of 5 minutes, dedup by `poll-<id>` and the runs unique key, pagination until exhausted with the cap kept, Retry-After honored for 429 and 503 with backoff and jitter (business, architecture: R4 and R6, Jira's `updated` has minute precision).
- Agent call: manual webhook guidance in manifest data (URL, "Comment created", JQL hint `project = <KEY>`, secret via the existing generate/paste) (business: gap 1 and 13 reduced to guidance since the webhook stays manual).
- Agent call: the signature check keeps only `sha256=`, pinned by a test (business, architecture: Atlassian documents only that method).
- Agent call: scoped tokens connect through the gateway after resolving the cloud id from `/_edge/tenant_info` (architecture: R5 without an extra form field).
- Agent call: connect 401, site, and 403/CAPTCHA mapped as in Architecture "Other decisions"; runtime 401 → reauth, 403 → unavailable, 5xx → unavailable (architecture).
- Agent call: no new health value and no new UI state; Jira copy follows Trello's manifest style (ui-ux: keeps the three-value enum and the existing dialogs).
- Agent call: Jira-specific rules are proved by mock e2e and API integration with a stand-in; the role-based connect → webhook → polling e2e runs locally on the fake provider's manual webhook, extending an existing spec when one is equivalent (testing: local e2e cannot reach Atlassian).
- Agent call: add one `webhook-configuration.int.test.ts` case with provider jira, and a small Jira stand-in in `webhooks.int.test.ts` that is dropped if it proves nothing beyond unit tests (testing).
- Agent call: no real tokens in fixtures; invented `test-token-not-real` style values (testing).

## Open questions

- Human decided at planning: a runtime 403, CAPTCHA or 503 shows Unavailable and returns to Working (BR-9); no OAuth 2.0 (3LO); the Jira webhook stays manual with better guidance (recorded in ADR-0106 and the runbook); a reconnect keeps the secret and the mode (BR-17); a 403 or CAPTCHA at connect is a whole-form banner with no field message (BR-6).
- Unverified, to check at plan time against Atlassian docs and a live site (the writer had no way to check): the `GET https://<site>/_edge/tenant_info` response shape (cloud id), and that Atlassian documents only the `sha256=` webhook signature method.

## E2E requirements

These rules are requirements. Each is what a user can see at the UI (the connect dialog, the Configure webhook dialog and the connection row are the outermost surface; the webhook intake and polling effects reach it through health, mode and runs); the feature is done when every case below passes as an e2e spec. Derived from this spec's business rules and ADR-0104, ADR-0105 and ADR-0106, not from the code.

### Rules

| Id    | Category            | Rule                                                                                                                                                                                                                                         | Source                                  |
| ----- | ------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------- |
| BR-1  | conditional-display | When an admin opens Connect or Reconnect for Jira, they see for Jira site, Account email and API token a help line saying where to find it, and a link to create an API token.                                                               | spec Business rules > Rules             |
| BR-2  | conditional-display | When the admin opens the API token field, the help says a scoped token is accepted and what scopes read and comment need.                                                                                                                    | spec Business rules > Rules             |
| BR-3  | validation          | When site, email or token is empty, the admin sees a field error on that field and nothing is saved.                                                                                                                                         | spec Business rules > Rules             |
| BR-4  | validation          | When the site is not an Atlassian Cloud address (wrong host, a path or a port), the admin sees an error on the Jira site field and nothing is saved.                                                                                         | spec Business rules > Rules             |
| BR-5  | feedback-state      | When Jira refuses the email or token (401), nothing is saved and the dialog shows the error on the API token field.                                                                                                                          | spec Business rules > Rules             |
| BR-6  | feedback-state      | When Jira answers 403 or a CAPTCHA lockout on Connect, nothing is saved and the dialog shows a banner for the whole form saying the account lacks permission or is locked and to sign in to Jira once; no field message and never "token refused". | spec Business rules > Rules             |
| BR-7  | feedback-state      | When Jira does not answer on Connect, the dialog says so, not "refused".                                                                                                                                                                     | spec Business rules > Rules             |
| BR-8  | state-transition    | When valid values are submitted, the connection is Working, the Jira projects are pickable, and no webhook is created or mode chosen. Same for a scoped token.                                                                               | spec Business rules > Rules             |
| BR-9  | state-transition    | When a working connection later gets a 403, a CAPTCHA lockout or a 503, it shows Unavailable while it lasts and returns to Working when Jira answers again; only a 401 shows Needs reconnect.                                                | spec Business rules > Rules             |
| BR-10 | conditional-display | When Configure webhook opens for Jira, the dialog shows the Webhook URL with copy, the event to select (comment created), a JQL filter hint, and the secret field with Generate and Copy.                                                    | spec Business rules > Rules             |
| BR-11 | state-transition    | When the admin saves a secret, the connection is ready, Webhook becomes selectable and the mode stays Polling; before that Webhook cannot be selected.                                                                                       | spec Business rules > Rules             |
| BR-12 | side-effect         | On a Webhook board, a delivery signed with the connection's secret starts a run; a wrong or missing signature starts none.                                                                                                                   | spec Business rules > Rules             |
| BR-13 | side-effect         | On a Polling board, a comment made after the last poll starts a run, including a comment older than the cursor on an issue updated since, and one beyond the first 50 results.                                                              | spec Business rules > Rules             |
| BR-14 | side-effect         | When the same comment is seen twice (poll overlap, or webhook plus poll), only one run starts.                                                                                                                                               | spec Business rules > Rules             |
| BR-15 | feedback-state      | When Jira rate-limits (429, or 503 with Retry-After), polling pauses until the time Jira named and then resumes without losing comments.                                                                                                     | spec Business rules > Rules             |
| BR-16 | permission          | Without `connection:create` there is no Connect, Reconnect or Configure webhook item and the calls answer 403; another org or project answers 404.                                                                                           | spec Business rules > Rules; ADR-0104   |
| BR-17 | state-transition    | When a reconnect succeeds, the webhook secret and the mode are kept.                                                                                                                                                                         | spec Business rules > Rules             |
| BR-18 | side-effect         | When the connection is disconnected, it is removed even if Jira is unreachable; the Disconnect text says to delete the webhook in Jira.                                                                                                      | spec Business rules > Rules             |

### Test cases

#### BR-1: Help line and link on each Jira field

| Case   | Type     | Env  | Given                                                                    | Steps                                                                 | Expected                                                                                                                                                                                                                                                                      |
| ------ | -------- | ---- | ------------------------------------------------------------------------ | --------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| TC-1.1 | positive | mock | Signed in as a project admin; project with no Jira connection (mocked providers list includes Jira) | 1. Open the project's connections. 2. Open Connect for Jira.             | The form shows Jira site, Account email, API token. Under Jira site: "The address you open Jira at, like https://your-team.atlassian.net. No path." Under Account email: "The email of the Atlassian account that owns the token." Under API token a help line and a link "Create an API token" pointing to `https://id.atlassian.com/manage-profile/security/api-tokens`. |
| TC-1.2 | positive | mock | Signed in as a project admin; project with a working Jira connection      | 1. Open the connection row menu. 2. Press Reconnect.                     | The Reconnect dialog shows the same three help lines and the "Create an API token" link.                                                                                                                                                                                      |

#### BR-2: Scoped token help

| Case   | Type     | Env  | Given                                          | Steps                                              | Expected                                                                                                                                                                                  |
| ------ | -------- | ---- | ---------------------------------------------- | -------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| TC-2.1 | positive | mock | Signed in as a project admin; Connect for Jira open | 1. Read the help under the API token field.        | The help says a scoped token works too and that it needs `read:jira-work` and `write:jira-work` (read issues and add comments).                                                           |

#### BR-3: Empty site, email or token

| Case   | Type     | Env  | Given                                                | Steps                                                                                      | Expected                                                                                                                                       |
| ------ | -------- | ---- | ---------------------------------------------------- | ------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------- |
| TC-3.1 | negative | mock | Connect for Jira open, all fields empty              | 1. Press Connect.                                                                           | Jira site shows "Enter your Jira site address."; Account email shows "Enter the account email."; API token shows "Enter the API token."; no Jira connection appears in the list after closing the dialog. |
| TC-3.2 | negative | mock | Connect for Jira open                                | 1. Fill email `you@example.com` and token `test-token-not-real`. 2. Leave Jira site empty. 3. Press Connect. | Only Jira site shows "Enter your Jira site address."; the other two fields show no error; nothing is saved.                                     |
| TC-3.3 | negative | mock | Connect for Jira open                                | 1. Fill site `https://your-team.atlassian.net` and token `test-token-not-real`. 2. Leave email empty. 3. Press Connect. | Only Account email shows "Enter the account email."; nothing is saved.                                                                          |
| TC-3.4 | negative | mock | Connect for Jira open                                | 1. Fill site `https://your-team.atlassian.net` and email `you@example.com`. 2. Leave API token empty. 3. Press Connect. | Only API token shows "Enter the API token."; nothing is saved.                                                                                  |

#### BR-4: Site must be an Atlassian Cloud address

| Case   | Type       | Env  | Given                                  | Steps                                                                                              | Expected                                                                                                                                       |
| ------ | ---------- | ---- | -------------------------------------- | -------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------- |
| TC-4.1 | negative   | mock | Connect for Jira open                  | 1. Fill site `https://jira.example.com`, email `you@example.com`, token `test-token-not-real`. 2. Press Connect. | Jira site shows "Enter your Atlassian Cloud address, like https://your-team.atlassian.net, with no path or port."; nothing is saved.            |
| TC-4.2 | boundary   | mock | Connect for Jira open                  | 1. Fill site `https://your-team.atlassian.net/jira` (a path) and valid email and token. 2. Press Connect. | The same error on Jira site; nothing is saved.                                                                                                  |
| TC-4.3 | boundary   | mock | Connect for Jira open                  | 1. Fill site `https://your-team.atlassian.net:8443` (a port) and valid email and token. 2. Press Connect. | The same error on Jira site; nothing is saved.                                                                                                  |
| TC-4.4 | positive   | mock | Connect for Jira open, Jira accepts    | 1. Fill site `https://your-team.atlassian.net`, valid email and token. 2. Press Connect.            | No error on Jira site; the connection is added (the rule is not always on).                                                                     |

#### BR-5: Refused email or token

| Case   | Type     | Env  | Given                                                   | Steps                                                                                                            | Expected                                                                                                                                                                  |
| ------ | -------- | ---- | ------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| TC-5.1 | negative | mock | Connect for Jira open; the mocked Jira answers 401      | 1. Fill a valid site, email `you@example.com`, token `test-token-not-real`. 2. Press Connect.                     | API token shows "Jira refused the email or token. Check both; Jira does not say which one is wrong."; no field message on Jira site or Account email; the token field is empty; no refused banner; no connection is added. |

#### BR-6: 403 or CAPTCHA lockout on Connect

| Case   | Type     | Env  | Given                                                       | Steps                                                                             | Expected                                                                                                                                                                                                                         |
| ------ | -------- | ---- | ----------------------------------------------------------- | --------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| TC-6.1 | negative | mock | Connect for Jira open; the mocked Jira answers 403          | 1. Fill valid site, email and token. 2. Press Connect.                             | A banner over the whole form: title "Jira would not let this account in", body "The account lacks permission or is locked. Sign in to Jira once in a browser, then try again."; no message on any field; the API token field is cleared; no connection is added; the text "refused the email or token" is not shown. |
| TC-6.2 | negative | mock | Connect for Jira open; the mocked Jira answers with a CAPTCHA lockout | 1. Fill valid site, email and token. 2. Press Connect.                  | The same banner and the same outcome as TC-6.1.                                                                                                                                                                                  |

#### BR-7: Jira does not answer on Connect

| Case   | Type     | Env  | Given                                                | Steps                                                  | Expected                                                                                                                                              |
| ------ | -------- | ---- | ---------------------------------------------------- | ------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------- |
| TC-7.1 | negative | mock | Connect for Jira open; the mocked Jira does not answer | 1. Fill valid site, email and token. 2. Press Connect. | The dialog shows the "did not answer" banner; it does not show the refused banner or the API token refusal message; no connection is added. |

#### BR-8: Valid connect

| Case   | Type     | Env   | Given                                                                    | Steps                                                                                                              | Expected                                                                                                                                                                                  |
| ------ | -------- | ----- | ------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| TC-8.1 | positive | mock  | Project admin; Connect for Jira open; the mocked Jira accepts the values | 1. Fill valid site, email and token. 2. Press Connect. 3. Open the project's board setup and open the project picker. | The Jira row shows Working; the Jira projects are listed and pickable; Configure webhook is in the row menu but no webhook is shown as set up and the trigger mode is not Webhook.      |
| TC-8.2 | positive | mock  | As TC-8.1, with a scoped token (`test-token-not-real`) that only the gateway accepts | 1. Fill valid site, email and the scoped token. 2. Press Connect.                                      | The same result as TC-8.1: row Working, no field or banner message, projects pickable.                                                                                                    |
| TC-8.3 | state    | local | Project admin; stack up with the fake provider; project with no connection | 1. Connect the fake provider with valid values. 2. Open the connection row.                                    | The row shows Working; the trigger mode shows Polling; Webhook is not selectable (webhook not configured).                                                                                |

#### BR-9: Runtime 403, CAPTCHA, 503, 401

Not e2e: needs an Atlassian outage state and a returning answer; local e2e runs fake plugins only; proved by unit (spec ## Testing).

#### BR-10: Manual webhook dialog values

| Case    | Type       | Env  | Given                                                                  | Steps                                                                 | Expected                                                                                                                                                                                                                                                                  |
| ------- | ---------- | ---- | ---------------------------------------------------------------------- | --------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| TC-10.1 | positive   | mock | Project admin; working Jira connection, no secret saved                | 1. Open the row menu. 2. Press Configure webhook.                     | The dialog shows the Webhook URL with a copy control; "Events: Comment created"; "JQL filter (optional): project = <KEY>"; four numbered steps; a secret field with Generate and Copy; the tip that creating a webhook in Jira needs the Administer Jira permission and is set up by hand; a link to the Jira runbook. |
| TC-10.2 | positive   | mock | As TC-10.1                                                             | 1. Press Generate. 2. Press Copy next to the secret.                  | The secret field is filled with a value; Copy confirms the value was copied.                                                                                                                                                                                              |
| TC-10.3 | state      | mock | Project admin; Jira connection with a secret already saved             | 1. Open Configure webhook.                                            | The dialog shows the saved note and the secret masked; the secret value is not shown in clear.                                                                                                                                                                            |

#### BR-11: Saving a secret makes Webhook selectable

| Case    | Type       | Env   | Given                                                                              | Steps                                                                                                                  | Expected                                                                                                                                              |
| ------- | ---------- | ----- | ---------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------- |
| TC-11.1 | negative   | local | Project admin; fake provider connection with a manual webhook, no secret saved      | 1. Open the trigger mode setting. 2. Try to select Webhook.                                                           | Webhook cannot be selected (refused: the webhook is not configured); the mode stays Polling.                                                          |
| TC-11.2 | positive   | local | As TC-11.1                                                                         | 1. Open Configure webhook. 2. Press Generate. 3. Save the secret. 4. Close the dialog and open the trigger mode setting. | The connection is ready; Webhook is selectable; the mode still shows Polling.                                                                         |
| TC-11.3 | state      | local | As TC-11.2, secret saved                                                           | 1. Select Webhook. 2. Reload the page.                                                                                 | The mode shows Webhook after the reload.                                                                                                              |

#### BR-12: Signed delivery starts a run

Not e2e: no local e2e path to Jira; proved by unit and API integration with a stand-in (spec ## Testing).

#### BR-13: Polling reads every new comment

Not e2e: needs search lag and a timer; proved by unit with recorded Jira exchanges (spec ## Testing).

#### BR-14: Same comment seen twice gives one run

Not e2e: needs poll overlap timing; proved by unit and API integration (spec ## Testing).

#### BR-15: Rate limit pauses polling

Not e2e: needs a Jira rate-limit state and a timer; proved by unit with an injected clock and random (spec ## Testing).

#### BR-16: Permission and tenant scope

| Case    | Type       | Env   | Given                                                                                   | Steps                                                                                                              | Expected                                                                                                                                              |
| ------- | ---------- | ----- | --------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------- |
| TC-16.1 | permission | mock  | Signed in as a project member without `connection:create`; project has a Jira connection | 1. Open the project's connections. 2. Open the row menu.                                                         | The row shows connection health and trigger mode read-only; the menu has no Reconnect and no Configure webhook; there is no Connect for Jira.         |
| TC-16.2 | permission | mock  | As TC-16.1, signed in as a project viewer                                               | 1. Open the project's connections. 2. Open the row menu.                                                           | The same as TC-16.1.                                                                                                                                  |
| TC-16.3 | positive   | local | Project admin; stack up; fake provider with a manual webhook                            | 1. Connect the fake provider. 2. Open Configure webhook, Generate, save the secret. 3. Select Webhook. 4. Select Polling. | Each step succeeds: row Working, then ready, then mode Webhook, then mode Polling.                                                                   |
| TC-16.4 | permission | local | A connection with a saved secret; signed in as a project member                         | 1. Send the webhook-configuration PUT for the connection (`PUT /api/projects/:projectId/connections/:connectionId/webhook-configuration`) with a secret. | The response is 403; the saved secret and ready flag are unchanged.                                                                                   |
| TC-16.5 | permission | local | As TC-16.4, signed in as a project viewer                                               | 1. Send the same PUT. 2. Send `GET` on the same route.                                                             | Both answer 403.                                                                                                                                      |
| TC-16.6 | permission | local | An admin of another project (P2) in the same org, and an admin of another org            | 1. As the P2 admin, send `GET` on the first project's webhook-configuration route. 2. As the other org's admin, send the same request. | Both answer 404; no connection data is returned.                                                                                                      |

#### BR-17: Reconnect keeps secret and mode

| Case    | Type  | Env   | Given                                                                                                  | Steps                                                                                                    | Expected                                                                                                                                                      |
| ------- | ----- | ----- | ------------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| TC-17.1 | state | mock  | Project admin; Jira connection (mocked, secret saved, mode Webhook)                                    | 1. Open the row menu. 2. Press Reconnect.                                                                 | The dialog shows no note saying reconnecting removes the webhook.                                                                                             |
| TC-17.2 | state | local | Project admin; fake provider connection (manual webhook), secret saved, mode Webhook                   | 1. Press Reconnect. 2. Fill valid new credentials. 3. Press Connect. 4. Open Configure webhook and the trigger mode setting. | The reconnect succeeds, the row shows Working; mode is still Webhook; the secret is still saved (saved note shown) and the connection is still ready.         |

#### BR-18: Disconnect

| Case    | Type     | Env  | Given                                                                      | Steps                                                                                                 | Expected                                                                                                                                                              |
| ------- | -------- | ---- | -------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| TC-18.1 | positive | mock | Project admin; Jira connection                                             | 1. Open the row menu. 2. Press Disconnect.                                                             | The Disconnect confirmation says to delete the webhook in Jira.                                                                                                       |
| TC-18.2 | negative | mock | As TC-18.1; the mocked Jira does not answer                                | 1. Press Disconnect. 2. Confirm.                                                                       | The connection disappears from the list with no error; it stays gone after a reload.                                                                                  |

### Open questions

- Q1 (BR-11, TC-11.1): the text shown when Webhook is selected before it is configured is not stated in the sources. Until answered, the case asserts that Webhook is not selected and the mode stays Polling.
- Q2 (BR-18, TC-18.1): the exact Disconnect wording is set at implementation ("The exact wording is set at implementation from Trello's style"). Until answered, the case asserts that the text tells the admin to delete the webhook in Jira.
- Q3 (BR-1, BR-2, TC-1.2, TC-2.1): the help line for API token is only partly quoted in the spec (the full line is in the stories). Until answered, the case asserts it mentions a scoped token and the two scopes.
- Q4 (BR-7, TC-7.1): the text of the existing "did not answer" banner is not quoted in the spec. Until answered, the case asserts only that it says Jira did not answer and is not the refused banner.
- Q5 (BR-16, TC-16.1, TC-16.2): how the read-only mode is drawn for a member is not stated for Jira. Until answered, the case asserts only that Connect, Reconnect and Configure webhook are absent.
- Q6 (BR-8, TC-8.2): the scoped-token connect needs a mock that only the gateway accepts; how the mock produces this state is a test-environment detail, noted for the implementer.
