<!-- dev-plan: kind=spec id=gitlab-connection-parity rev=4 hash=a6a2ec75981a source=issue#474 -->
# GitLab connection parity design

Status: draft. Sensitive paths: secrets/tokens (connection credentials), webhooks (GitLab signature verification and the signing token).
Source: issue #474

## Summary

The GitLab connection offers one pasted-token method, does not check scopes and refuses a replaced bot token.
A project admin now chooses Bot account or Personal access token, gets the token checked at connect, can replace it, and sets up the webhook with a signing token that GitLab generates.
Only the GitLab connection changes; the runner and comment handling stay as they are.

## Business rules

Confirmed by the human at planning time.

### Goal

A GitLab connection works like a GitHub connection: the admin connects with a bot or with a personal access token.

### Actors

| Actor | May do |
| ----- | ------ |
| Project or org admin and owner (`connection:create`, `project:update`, project) | Connect, reconnect (replace the token), configure the webhook, disconnect, change the listener mode |
| Member and viewer | None of the above; they hold neither `connection:create` nor `connection:read`, and may not change the listener mode |
| GitLab user (outside Agent Desk) | Creates the bot and the token; a GitLab Maintainer adds the webhook by hand and generates its signing token |
| Desk user with `connection:read` | Sees the connection |
| People in GitLab | See the connection's identity on comments and merge requests |

### Rules

Surface: UI (the connections screen is the outermost surface the change reaches).

| Id    | Category            | Rule |
| ----- | ------------------- | ---- |
| BR-1  | conditional-display | When a project admin selects Connect on GitLab, they see a choice of Bot account or Personal access token, each with its own description and field help. |
| BR-2  | side-effect         | When an admin connects Bot account with a valid service account, project or group token → the connection is listed with the account name, token kind, scopes and expiry of that kind. |
| BR-3  | side-effect         | When an admin connects a valid personal access token → the connection is listed under the person's username with token kind, scopes and expiry. |
| BR-4  | validation          | When the token kind does not match the method → nothing saved; message on the token field. |
| BR-5  | validation          | When the token lacks `api` or `write_repository` → nothing saved; token field message names the required scopes. |
| BR-6  | validation          | When the token is expired, revoked or unknown to GitLab → nothing saved; message on the token field. |
| BR-7  | state-transition    | When an admin reconnects with a new token of the same project, group or account → saved, connection healthy, project settings and user mappings kept. |
| BR-8  | validation          | When the new token is for another project, group or account → refused; the old token stays. |
| BR-9  | permission          | When a member or viewer tries to connect or reconnect → refused. |
| BR-10 | state-transition    | When the token expires or is revoked and the desk next uses it → the connection shows needs reconnect. |
| BR-22 | feedback-state      | When GitLab does not answer during connect → nothing saved; the dialog says GitLab did not answer. |
| BR-23 | persistence         | When the same bot, project, group or person is connected again in a project → the one connection is updated, no second row. |
| BR-24 | conditional-display | When an admin reconnects → the dialog opens on the method the connection was made with. |
| BR-27 | side-effect         | When a mapped Developer comments a command on a project connected either way → a run starts as before and its comments and MR show the connection's identity. |
| BR-28 | feedback-state      | When an admin opens Configure webhook on a GitLab connection → the Webhook URL is the only copy box, there is a field to paste the signing token, and numbered steps say to add the webhook in GitLab, generate the signing token there, tick Comments and Confidential comments under Trigger, and enable SSL verification. |
| BR-29 | state-transition    | When an admin saves the signing token GitLab generated → the Webhook mode can be chosen for the sides that use the connection (before that it cannot). |
| BR-30 | validation          | When a delivery has no signature, a signature that does not match the saved signing token, or an old timestamp → it is refused and no run starts; a Secret token alone is not accepted. |
| BR-31 | persistence         | When an admin reconnects with a new access token → the Webhook URL, saved signing token and Webhook mode stay; nothing is changed in GitLab. |
| BR-32 | permission          | When a member or viewer tries to view or save the webhook configuration → refused. |
| BR-33 | side-effect         | When the webhook is set up as instructed and a mapped Developer comments a command on an issue or merge request → a run starts at once. |
| BR-34 | happy-path          | When an admin connects with either method on gitlab.com or on a self-managed GitLab → the connection is saved, its details are those of that GitLab, and its repositories and boards can be chosen. |
| BR-35 | permission          | When someone switches a project's side to Webhook or back → only a role with `project:update` on that project can (owner, admin); a member or viewer is refused. |
| BR-36 | feedback-state      | When an admin opens Configure webhook on a GitLab connection → a warning says that with Confidential comments ticked, a command in an internal note gets a reply visible to everyone who can see the issue or merge request. |
| BR-37 | validation          | When the admin saves a value that is not a GitLab signing token → nothing is saved and the signing token field shows a message. |
| BR-38 | feedback-state      | When an admin opens Configure webhook on a GitLab connection → it says the signing token needs GitLab 19.1 or later, and that older GitLab uses Polling. |

Ids are stable; BR-11 to BR-21, BR-25 and BR-26 were dropped and are not reused.

### Not observable

- The runbook rewrite, including the token role (Developer; Maintainer only for whoever adds the webhook) and the correct project-scoped paths: it is documentation, not something the surface shows.
- The manage link: no connection row shows it. It is stored correct per token kind, and there is none for a service account; this is proved below the UI.

### States

- Active → needs reconnect: an expired or revoked token, or a 401/403 from GitLab (ADR-0105, `plugins/gitlab/src/client.ts`).
- Needs reconnect → active: a valid token of the same identity.
- Forbidden: changing the identity of a connection in place, which includes switching between Bot account and Personal access token.
- Ticket, run and session states are not touched.

### Limits and validation

- Method choice, then one required, masked access token field per method.
- Both methods work on gitlab.com and on a self-managed GitLab: one `GITLAB_BASE_URL` per installation, path prefix allowed.
- The token kind matches the method; the scopes include `api` and `write_repository`; the token is not expired or revoked. Extra scopes are accepted.
- A token with no expiry date is accepted and shown as "Never".
- The GitLab role is not checked at connect.
- Every refused token, including one GitLab rejects outright, shows one message per method under the token field, naming the conditions.
- The webhook takes a signing token only, generated by GitLab and pasted into Agent Desk; Agent Desk generates nothing. A valid value is `whsec_` followed by base64, and the existing length limit of 16 to 256 characters applies to the save request.
- A delivery is refused when its timestamp is more than 300 seconds before or after now. There is no Secret token fallback; a GitLab older than 19.1 uses Polling.

### Edge cases

- GitLab down or rate limited at connect: nothing saved; the existing "did not answer" message.
- The same identity connected again in the same project: one connection, token replaced. In another project: a separate connection.
- Two admins replacing the token at once: the last save wins (existing).
- Disconnect with runs in progress: refused (existing).
- A personal or service account token that reaches no project: connects and lists nothing (existing).
- GitLab shows the signing token once. If it is lost, generate a new one and save it again; until both match, deliveries are refused.
- A resent delivery keeps its id and starts no second run (ADR-0106 dedupe).

### Tenancy and permission

The connection row and its Secret are per org and project (ADR-0104, ADR-0105). No new route, permission or role. Another org's or another project's connection answers 404; a lower role gets 403. The listener mode is changed with `projects.update` (`project:update`, project level): owner and admin may, member and viewer are refused (ADR-0104). The access token and the signing token are never in Postgres, logs, errors or events.

Provider text stays in the GitLab plugin manifest. Token names, project and group paths and usernames from GitLab are shown as plain data.

### Lifecycle, compatibility and side effects

- The access token and the signing token live only in the SecretStore; a replace overwrites and a disconnect deletes (ADR-0105). Audit is as today. User mappings, project sides, the Webhook URL, the signing token and the Webhook mode are kept when the access token is replaced.
- GitHub and other providers are unchanged, including their webhook dialog and secret. The OAuth "as a person" rule of the 2026-12-04 spec is superseded (ADR-0105 has none).
- What a user sees: the connection row, the banner and the webhook dialog. No new comments or notifications.

### Out of scope

- The runner: `GITLAB_HOST`, the CLI name, the "Authorized by" line and the commit-author bot fallback.
- Comment handling: webhook and polling intake, internal notes and member lookup.
- github.com links on GitLab projects (they are project screens, not the connection).
- OAuth application sign-in, token broker, automatic webhook registration.
- Per-connection GitLab address, private CA and proxy in run pods.
- Deployment-wide `BOT_NAME` against the per-connection bot identity.
- Cross-project `closes_issues`, directory size limits.

## Architecture

Confirmed by the human at planning time.

### Overview

```mermaid
flowchart LR
    subgraph web["apps/web"]
        SCREEN["connections screen"]
        DIALOG["WebhookConfigDialog"]
    end
    SCREEN -->|"method and token"| API["connections API (apps/api)"]
    DIALOG -->|"signing token"| API
    CONTRACTS["packages/contracts"] -.->|"issuedSecret"| API
    CORE["packages/core"] -->|"copies issuedSecret"| API
    SDK["packages/plugin-sdk"] -.->|"manifest field"| PLUGIN
    API -->|"connect, check, verify"| PLUGIN["GitLab plugin (plugins/gitlab)"]
    PLUGIN -->|"REST: user, token self, project or group"| GITLAB["GitLab"]
    API -->|"connection row"| PG[("Postgres")]
    API -->|"access token, signing token"| SECRETS["SecretStore"]
    GITLAB -->|"signed comment webhook"| API
    classDef changed stroke-width:3px
    class DIALOG,API,CONTRACTS,CORE,SDK,PLUGIN changed
```

Connect, verification and the manifest change in `plugins/gitlab`. One additive field goes from `packages/plugin-sdk` to `packages/contracts`, is copied by `packages/core`, is format-checked in `apps/api` and is used by the web dialog. `apps/worker`, `packages/db` and the runner are unchanged. No provider name appears outside the plugin (AGENTS.md rule 3, ADR-0105).

Provider-issued secret:

- The manifest `webhookSetup` gets an optional `issuedSecret {label, help, pattern?, invalid?}`: the provider generates the value and the person pastes it. `WebhookSetupDto` and `WebhookConfigurationDto` mirror it as an optional field (`packages/contracts/src/schemas/connections.ts`). Absent means today's behaviour ("Webhook secret", Generate).
- It is additive: `CONTRACT_VERSION` goes from 2.3.0 to 2.4.0, the `gitlab` and `fake` `contractVersion` are 2.4.0, and the testkit checks `issuedSecret` only with `usesSecret` and a compiling pattern (ADR-0105: an SDK change updates the testkit and the fake).
- `packages/core` copies it in `webhookSetupOf` (`providers/host.ts`) and `providers/to-dto.ts`.
- `apps/api` returns it, and `putWebhookConfiguration` (`apps/api/src/connections/connections.service.ts`) refuses a secret that does not match the pattern. `UpdateWebhookConfigurationRequest` keeps 16 to 256 characters.

Plugin manifest (`manifest.ts`):

- Two form methods, `bot` and `pat`. Both have `actsAsPerson: false` (the SDK requires it for forms; GitHub's token method does the same).
- `webhookSetup`: `values` is empty (the host adds the Webhook URL, the only copy box), `usesSecret` is true, `issuedSecret` and six `steps` carry the copy under UI and Storybook. `issuedSecret.pattern` is `^whsec_[A-Za-z0-9+/]+={0,2}$`. `webhookTip` is unchanged.

Connect (`connect.ts`):

- Calls `GET /user` and `GET /personal_access_tokens/self`.
- Refuses a kind that does not match the method, a missing `api` or `write_repository` scope, and an inactive, expired or revoked token. A token with no expiry date is accepted.
- Kind: a bot user with username `project_<id>_bot*` is a project token and `group_<id>_bot*` a group token; another bot is a service account; a user that is not a bot is a personal token.
- `externalId`: `project:<id>` for a project token, `group:<id>` for a group token, the user id for a service account or personal token.
- `accountName`: the project path (`GET /projects/:id`), the group path (`GET /groups/:id`), else the username.
- `manageUrl`: the project or group access tokens page, the personal token page, or null for a service account.
- `displayValues`: kind, scopes, expiry.
- Every refusal, including a GitLab 401 or 403, is `setup_field_invalid` on the field `token`, with one message per method.
- `registerWebhookTarget` (deprecated, never called by the host, registers a secret token) is removed with its tests.

Token replacement needs no change in the API: the new token yields the same `external_id`, so the existing same-account rule of `upsert` passes. Another identity gets 409 as today. Intake is unaffected because it uses the connection's stored `external_id`.

The stored credential stays `{token}`; expiry is for display only, because `mintWorkspaceToken` reads `credential.expiresAt` (`plugins/gitlab/src/code.ts`).

Verification (`webhook.ts`), which replaces `X-Gitlab-Token` entirely:

- Reads the headers `webhook-id`, `webhook-timestamp` and `webhook-signature`, in any case.
- The stored secret must be `whsec_<base64>`; the key is the base64 decode.
- HMAC-SHA256 over `{webhook-id}.{webhook-timestamp}.{raw body}`; the expected value is `v1,<base64>`, compared in constant time against every space-separated entry.
- The raw body is the exact bytes kept by `captureWebhookRawBody` (limit 1 MiB), handed on as a utf8 string; invalid utf8 fails closed.
- The timestamp must be within 300 seconds of `deps.now` either way; `createWebhookPart` receives `now`.
- `deliveryId` is the signed `webhook-id` (stable across retries) instead of the unsigned `X-Gitlab-Event-UUID`, so a replay cannot look new.
- The unsigned `X-Gitlab-Event` still only selects the event type.
- A bad signature gets 401 and nothing is recorded.

Web dialog (`apps/web/src/components/WebhookConfigDialog.tsx`): with `issuedSecret` the field label and help come from it, the lead and the saved note say to paste (built from the label, no provider name), there is no Generate and no Copy secret, the input is masked, and the value is trimmed and checked against the pattern, with `invalid` as the field error. Without it the dialog is unchanged (GitHub, Jira, the fake). `mocks/msw/connections.ts` passes `issuedSecret`.

To fix at build time: while the dialog loads, or when loading fails, it has no configuration and so cannot know that the secret is provider-issued. The approved loading and load-error stories therefore show the old lead line ("Webhooks are set up by hand. Put these values in GitLab, then save your secret here."). The build must correct this.

Failure and load: a bad token gives the field message, GitLab being down gives the existing problem, a later expiry gives `needs_reconnect`. A connect makes at most 3 requests (`/user`, token self, project or group). Webhooks need GitLab 19.1 or later; polling does not.

Internal notes: comment handling does not change in code. Intake accepts `Note Hook` and `Confidential Note Hook` without checking an internal flag, and polling reads internal notes too. So a `/command` in an internal note from a mapped Developer can start a run, and Agent Desk's replies are ordinary comments (the finish reply can carry the end of the run output). Ticking Confidential comments can bring the same to webhook mode; it is also what delivers comments on confidential issues. Agent call: keep the tick, as the requirement asks, and add a warning as a dialog step and in the runbook. The fix belongs to comment handling, as a follow-up.

gitlab.com and self-managed: connect works on gitlab.com (`GITLAB_BASE_URL` empty) and on a self-managed GitLab (an https base, path prefix allowed). All API calls and manage links are built from `config.baseUrl` (`plugins/gitlab/src/config.ts`, `client.ts`); unit cases cover the default and a prefixed self-managed base. Runner behaviour on self-managed (`GITLAB_HOST`) stays out.

Runbook (`docs/runbooks/connect-gitlab.md`):

- Both methods and the scopes `api` and `write_repository`.
- The token role is Developer; Maintainer is only for whoever adds the webhook in GitLab.
- Connections are made at `https://<host>/o/<org-slug>/p/<project-id>/desk/connections`; the listener mode (Polling or Webhook) is set on Repository and board, at `https://<host>/o/<org-slug>/p/<project-id>/desk/agent?tab=github`.
- The webhook walk-through with the signing token, GitLab 19.1 or later, and the internal-note warning.

### Data model

Migration: No schema change.

### API

No new endpoint. The webhook configuration contract gains the optional `issuedSecret` (`CONTRACT_VERSION` 2.3.0 → 2.4.0). The routes the feature goes through:

| Method | Path | Who may call it | Request | Response | Contract |
| ------ | ---- | --------------- | ------- | -------- | -------- |
| POST | `/api/projects/:projectId/connections` | `connection:create` (project) | method and token; tenant data: connection row and its Secret | connection | `projectConnections.connect`, unchanged |
| PUT | `/api/projects/:projectId/connections/:connectionId/credential` | `connection:create` (project) | new token; tenant data: connection row and its Secret | connection | `projectConnections.credentialUpdate`, unchanged |
| GET | `/api/projects/:projectId/connections/:connectionId/webhook-configuration` | `connection:create` (project) | none; tenant data: connection setup state and webhook secret state | URL, values, steps, `issuedSecret`, configured flag; never the secret | `projectConnections.webhookConfigurationGet`, adds `issuedSecret` |
| PUT | `/api/projects/:projectId/connections/:connectionId/webhook-configuration` | `connection:create` (project) | secret; tenant data: connection row and webhook secret | webhook configuration; 400 field problem at `/secret` with the plugin's `invalid` text when the pattern does not match | `projectConnections.webhookConfigurationReplace`, adds `issuedSecret` to the response |
| PATCH | `/api/projects/:projectId` | `project:update` (project) | listener mode per side; tenant data: project settings | project | `projects.update`, unchanged: no route, permission or code change |

Webhook intake, `POST /webhooks/gitlab/:orgId/:connectionId`, keeps its route and stays public: the secret comes from the SecretStore and the plugin verifies the signature before any database read.

Naming: the existing paths are kept as they are.

### Folder structure

```text
packages/plugin-sdk/
├── src/
│   ├── manifest.ts                        # M  `issuedSecret`
│   ├── version.ts                         # M  2.4.0
│   └── testkit/
│       └── checks.ts                      # M  `issuedSecret` check
└── test/
    ├── schemas.test.ts                    # M  field and version
    └── testkit.test.ts                    # M  check and version
packages/contracts/
└── src/schemas/
    └── connections.ts                     # M  `issuedSecret` on both DTOs
packages/core/
├── src/providers/
│   ├── host.ts                            # M  `webhookSetupOf` copies `issuedSecret`
│   └── to-dto.ts                          # M  the same for ProviderDto
└── test/providers/
    └── host.test.ts                       # M  copy cases
plugins/fake/
└── src/
    └── manifest.ts                        # M  contractVersion 2.4.0
plugins/gitlab/
├── src/
│   ├── connect.ts                         # M  token checks and identity; `registerWebhookTarget` removed
│   ├── index.ts                           # M  passes `now` to the webhook part
│   ├── manifest.ts                        # M  methods, webhook setup, `issuedSecret`, contractVersion
│   └── webhook.ts                         # M  signature and timestamp verification, `webhook-id` delivery id
└── test/
    ├── connect.test.ts                    # M  method, scope, expiry, identity, base URL, webhook setup cases
    ├── contract.test.ts                   # M  signed headers, method id, no webhook target fixture
    ├── webhook.test.ts                    # M  signature cases
    └── fixtures/
        ├── README.md                      # M  lists the new files
        ├── group.json                     # A  GET /groups/:id
        ├── project.json                   # A  GET /projects/:id
        ├── token.self.json                # A  scopes, expiry, active/revoked (variants built in the test)
        ├── user.group-bot.json            # A  group token bot user
        ├── user.project-bot.json          # A  project token bot user
        └── user.service-account.json      # A  service account user
apps/api/
├── src/connections/
│   └── connections.service.ts             # M  returns `issuedSecret`, checks its pattern
└── test/
    ├── connections.int.test.ts            # M  replacement allowed and refused, signing token kept, access cases
    ├── projects.int.test.ts               # M  GitLab listener mode switch, lower roles refused
    ├── webhook-configuration.int.test.ts  # M  GitLab GET, bad format 400, mode readiness, access cases
    └── webhooks.int.test.ts               # M  GitLab signed delivery; wrong, missing, stale refused
apps/web/
├── src/
│   ├── components/
│   │   ├── ConnectDialog.test.tsx         # M  GitLab methods and reconnect on the saved method
│   │   ├── WebhookConfigDialog.stories.tsx  # M  provider-issued states
│   │   ├── WebhookConfigDialog.test.tsx   # M  provider-issued secret cases
│   │   └── WebhookConfigDialog.tsx        # M  provider-issued secret
│   ├── mocks/
│   │   ├── dto/
│   │   │   ├── connections.ts             # M  bot and personal connection fixtures
│   │   │   └── providers.ts               # M  GitLab entry as the real manifest
│   │   └── msw/
│   │       └── connections.ts             # M  passes `issuedSecret`
│   └── screens/
│       ├── connections.stories.tsx        # M  GitLab states and webhook dialog
│       └── storyIds.ts                    # M  new story ids
└── e2e/
    └── mock/
        └── connect-methods.spec.ts        # M  method step, rows, errors, reconnect, webhook dialog, lower roles
docs/
├── adr/
│   ├── 0105-provider-plugins-and-connections.md  # M  GitLab modes, identity, SDK 2.4.0
│   └── 0106-ticket-intake-and-triggers.md        # M  signing token, `webhook-id`, provider-issued secret
└── runbooks/
    └── connect-gitlab.md                  # M  methods, scopes, roles, paths, signing token, warning
```

The existing `plugins/gitlab/test/fixtures/user.json` stays the personal user response.

### Third-party libraries

No new library.

### Services and integrations

| Service | New or existing | How it is used |
| ------- | --------------- | -------------- |
| GitLab REST | existing | Adds token self, `projects/:id` and `groups/:id` at connect |
| SecretStore | existing | Holds the access token in `org-{orgId}-connection-{id}` and the signing token in the connection's `-webhook` entry; never in errors, logs, responses or display values |
| Postgres | existing | Connection row, as today |

### Configuration

No config change.

### Other decisions

- No events or workflows change. The worker and the runner are unchanged. No new `secretShapes` entry: the signing token never reaches a run.
- Sensitive paths: webhooks, secrets/tokens and connections, so `review:sensitive` and a high-effort security review.
- ADR: rewrite ADR-0105 (GitLab connect modes, identity rule, SDK 2.4.0) and ADR-0106 (GitLab signing token, `webhook-id`, provider-issued secret in the dialog) in place. No new ADR.

## UI and Storybook

Screens and components this changes: `/o/$org/p/$project/desk/connections` (connect dialog content, row details, webhook dialog). No new screen or route, and the web app names no provider. `WebhookConfigDialog` changes for a provider-issued secret (manual setup only; the managed body is unchanged). `ConnectDialog`, `ConnectionRow`, `ProviderCard` and `DisconnectDialog` are reused unchanged.

- `ConnectDialog` for GitLab: method choice, bot fields, personal fields, bot token refused, personal token refused, connecting, GitLab did not answer, reconnect with a token of another account.
- `ConnectionRow` for GitLab: bot and personal connected, needs reconnect (expired or revoked token). No "expires soon" state.
- `WebhookConfigDialog` for GitLab: signing token and steps, loading, failed to load, format error, token saved, saving, save error.
- Connections page loading, empty, error and permission-denied states: unchanged.

User flows:

1. Connect: Connections > GitLab card > Connect > choose Bot account or Personal access token > Continue > paste > Connect > toast "Connected GitLab.".
2. Wrong kind, missing scope, expired, revoked or unknown token: the method's one message under the token field; nothing saved; the secret is cleared.
3. GitLab unreachable: the existing "did not answer" banner.
4. Reconnect (row button or menu): opens on the saved method's field.
5. New token for the same project, group or account: saves, with the toast as today. A token of another account: the existing banner "Check the details and try again.", as for GitHub.
6. Configure webhook: GitLab row menu > Configure webhook > copy the Webhook URL > in GitLab follow the steps > paste the signing token > Save > toast "Webhook configured for GitLab.". A value that is not a signing token, or an empty one: the error under the field, nothing sent, the typed value stays. A failed save: the existing banner, value kept.

Connect copy (from the plugin manifest):

| Where | Text |
| ----- | ---- |
| `bot` label | "Bot account" |
| `bot` description | "Agent Desk acts as a bot. Comments and merge requests show the bot's name. Use a service account token, or a project or group access token." |
| `bot` field | "Access token" |
| `bot` help | "Needs the api and write_repository scopes. Give a project or group token the Developer role." |
| `bot` invalid | "Paste a service account, project or group access token with the api and write_repository scopes that has not expired." |
| `pat` label and field | "Personal access token" |
| `pat` description | "Agent Desk acts as you. Comments and merge requests show your login." |
| `pat` help | "Needs the api and write_repository scopes." |
| `pat` invalid | "Paste your own personal access token with the api and write_repository scopes that has not expired." |

Webhook dialog copy:

| Where | Text |
| ----- | ---- |
| Lead (web) | "Webhooks are set up by hand. Put these values in GitLab, then paste the signing token here." |
| Heading (web, existing) | "Put these in GitLab" |
| Only copy box | "Webhook URL" |
| Step 1 | "In GitLab 19.1 or later, open your project's Settings > Webhooks, add a webhook and paste the Webhook URL into URL. On an older GitLab, use Polling." |
| Step 2 | "Select Generate signing token and copy the token. GitLab shows it only once." |
| Step 3 | "Under Trigger, tick Comments and Confidential comments." |
| Step 4 | "Under SSL verification, tick Enable SSL verification." |
| Step 5 | "Save the webhook in GitLab, then paste the signing token below and select Save." |
| Step 6 | "Warning: with Confidential comments ticked, a command in an internal note gets a reply that everyone who can see the issue or merge request can read." |
| Field label | "Signing token" |
| Field help | "The token you generated in GitLab. It starts with whsec_." |
| Format error (also for empty, or outside 16 to 256 characters) | "This is not a GitLab signing token. Paste the token GitLab generated; it starts with whsec_." |
| Saved note (web) | "A signing token is saved. Paste a new one to replace it." |

- The web app builds the lead and the saved note from the field label; it holds no provider name and no `whsec_`. The field is masked. Buttons, the save error, the last event line and the toast are as today.
- `webhookTip` stays: "Webhooks need the Maintainer or Owner role on the GitLab project, and GitLab must be able to reach this Agent Desk address.". The runbook carries the version limit and the warning.
- An empty connect field shows the existing "Enter the <label>."; the dialog appends "Stored encrypted. It is never shown again.".
- Row details: "Token:" one of "Service account token", "Project access token", "Group access token", "Personal access token"; "Scopes:" the token's scopes; "Expires:" a date such as "12 Dec 2027", or "Never". A personal token row has no "as <login>".
- The row shows no manage link, as for GitHub; the stored link is correct per token kind.
- No "create token" link: manifest links are fixed https URLs and a self-managed GitLab has another host.

No new tokens, styles or layout; row detail lines wrap as other rows do. Queries, mutations, cache keys and accessibility wiring are unchanged. Connect, reconnect, disconnect and webhook configuration need `connection:create` (project); no new permission.

While the webhook dialog loads or fails to load it shows the old lead line in the approved stories; this is fixed at build time (see Architecture, web dialog).

Next stories: `apps/web/design/next-stories/gitlab-connection-parity/`: Next/gitlab-connection-parity/Screens/Connections#ProjectConnectionsGitLabMethod, Next/gitlab-connection-parity/Screens/Connections#ProjectConnectionsGitLabBotFields, Next/gitlab-connection-parity/Screens/Connections#ProjectConnectionsGitLabPersonalFields, Next/gitlab-connection-parity/Screens/Connections#ProjectConnectionsGitLabBotError, Next/gitlab-connection-parity/Screens/Connections#ProjectConnectionsGitLabPersonalError, Next/gitlab-connection-parity/Screens/Connections#ProjectConnectionsGitLabSaving, Next/gitlab-connection-parity/Screens/Connections#ProjectConnectionsGitLabUnavailable, Next/gitlab-connection-parity/Screens/Connections#ProjectConnectionsGitLabOtherAccount, Next/gitlab-connection-parity/Screens/Connections#ProjectConnectionsGitLabConnected, Next/gitlab-connection-parity/Screens/Connections#ProjectConnectionsGitLabNeedsReconnect, Next/gitlab-connection-parity/Screens/Connections#ProjectConnectionsGitLabWebhook, Next/gitlab-connection-parity/Screens/Connections#ProjectConnectionsGitLabWebhookLoading, Next/gitlab-connection-parity/Screens/Connections#ProjectConnectionsGitLabWebhookError, Next/gitlab-connection-parity/Components/WebhookConfigDialog#ProviderIssued, Next/gitlab-connection-parity/Components/WebhookConfigDialog#ProviderIssuedFormatError, Next/gitlab-connection-parity/Components/WebhookConfigDialog#ProviderIssuedSaved, Next/gitlab-connection-parity/Components/WebhookConfigDialog#ProviderIssuedSaving, Next/gitlab-connection-parity/Components/WebhookConfigDialog#ProviderIssuedSaveError

**Blocker: stories first.** The plan's first task promotes the next stories into `apps/web/src`; before it is done, no task that implements this UI in `apps/web/src/{app,features}` or wires it to data starts. No UI implementation work begins until that is done.

## Testing

Confirmed by the human at planning time.

Human decision (2026-12-13), in the human's words: "skip local, only mock e2e,". This change has mock e2e only. It is an exception to the local e2e rule in AGENTS.md (behaviour that crosses API, worker, runner or the fake pod) for this change only; `AGENTS.md` is not edited. A mock e2e proves what the screens show, not what the server does; server behaviour is proven by the unit, integration and component tests below. A rule with E2E env "—" has its reason under Not provable by e2e.

| Rule | Behaviour | Layer | Where the test lives | E2E env |
| ---- | --------- | ----- | -------------------- | ------- |
| BR-1 | Method choice with descriptions and help | component/story, e2e | `ConnectDialog.test.tsx`, `connections.stories.tsx`, `connect-methods.spec.ts` | mock |
| BR-2 | Bot connect: name, kind, scopes, expiry, identity; stored manage link | unit, e2e | `plugins/gitlab/test/connect.test.ts` (identity, manage link), `connect-methods.spec.ts` (row) | mock |
| BR-3 | Personal connect | unit, e2e | `connect.test.ts`, `connect-methods.spec.ts` (row) | mock |
| BR-4 | Kind mismatch refused | unit, integration, e2e | `connect.test.ts`, `connections.int.test.ts`, `connect-methods.spec.ts` | mock |
| BR-5 | Missing scope refused | unit, integration, e2e | `connect.test.ts`, `connections.int.test.ts`, `connect-methods.spec.ts` | mock |
| BR-6 | Expired, revoked or unknown token refused | unit, integration, e2e | `connect.test.ts`, `connections.int.test.ts`, `connect-methods.spec.ts` | mock |
| BR-7 | Token of the same identity replaces | integration, e2e | `connections.int.test.ts` (saved, settings and mappings kept), `connect-methods.spec.ts` (reconnect, row working) | mock |
| BR-8 | Token of another identity refused | integration, e2e | `connections.int.test.ts` (old token stays), `connect-methods.spec.ts` (banner) | mock |
| BR-9 | Lower role refused | integration, e2e | `connections.int.test.ts`, `connect-methods.spec.ts` (no controls) | mock |
| BR-10 | Expired or revoked token shows needs reconnect, and clears | unit (`checkConnection`), integration, e2e | `connect.test.ts`, `connections.int.test.ts`, `connect-methods.spec.ts` (row) | mock |
| BR-22 | GitLab does not answer | integration, e2e | `connections.int.test.ts`, `connect-methods.spec.ts` | mock |
| BR-23 | One connection per identity | integration | `connections.int.test.ts` | — |
| BR-24 | Reconnect opens on the saved method | component, e2e | `ConnectDialog.test.tsx`, `connect-methods.spec.ts` | mock |
| BR-27 | A command starts a run with the connection's token | unit, integration | `code.test.ts`, `board.test.ts` (`pollEvents`), `webhooks.int.test.ts` | — |
| BR-28 | Only the URL is a copy box; signing token field; numbered steps | unit, integration, component/story, e2e | `connect.test.ts` (`webhookSetup`: empty values, `issuedSecret`, exact steps), plugin-sdk `testkit.test.ts` and `schemas.test.ts`, core `host.test.ts`, `webhook-configuration.int.test.ts`, `WebhookConfigDialog.test.tsx` (no Generate, no Copy secret), stories, `connect-methods.spec.ts` | mock |
| BR-29 | Webhook mode is refused before the token is saved and selectable after | integration, e2e | `webhook-configuration.int.test.ts`, `connect-methods.spec.ts` | mock |
| BR-30 | Unsigned, mis-signed, stale and Secret-token-only deliveries get 401 and start no run | unit, integration | `webhook.test.ts`, `webhooks.int.test.ts` | — |
| BR-31 | A reconnect keeps URL, signing token and mode and writes no hook in GitLab | integration | `connections.int.test.ts` | — |
| BR-32 | Member and viewer cannot view or save the webhook configuration | integration, e2e | `webhook-configuration.int.test.ts`, `connect-methods.spec.ts` (no control) | mock |
| BR-33 | A signed issue or merge request note starts a run at once, without a poll | integration | `webhooks.int.test.ts` | — |
| BR-34 | Both methods on gitlab.com and self-managed: details, API and manage URLs, repositories and boards | unit | `connect.test.ts` (default and path-prefixed base), `code.test.ts` (`listRepos`), `board.test.ts` (`listBoards`) | — |
| BR-35 | Switching a side to Webhook or back needs `project:update`: member and viewer get 403 | integration | `apps/api/test/projects.int.test.ts` | — |
| BR-36 | The webhook dialog shows the internal-note warning | unit, component/story, e2e | `connect.test.ts` (step 6 of 6), stories, `connect-methods.spec.ts` | mock |
| BR-37 | A value that is not a signing token is not saved and shows the field message | integration, component, e2e | `webhook-configuration.int.test.ts` (400 at `/secret`, stored value unchanged), `WebhookConfigDialog.test.tsx` (no request sent, typed value stays), `connect-methods.spec.ts` | mock |
| BR-38 | The dialog says GitLab 19.1 or later, older GitLab uses Polling | unit, component/story, e2e | `connect.test.ts` (step 1), stories, `connect-methods.spec.ts` | mock |

Bug fixes start with a failing test:

- Replaced bot token refused: `connections.int.test.ts` "a new project token for the same project replaces the credential".
- Token without `write_repository` accepted: `connect.test.ts` "refuses a token without write_repository".
- One method only, step skipped: `connect-methods.spec.ts` "GitLab offers Bot account and Personal access token".
- Webhook setup says only "Events to subscribe to: Comments": `connect.test.ts` "webhookSetup".

Signature cases (`plugins/gitlab/test/webhook.test.ts`, injected `now`):

- Accept: a valid `v1,` signature; one valid entry among several; headers in any case; a timestamp exactly 300 s old or ahead.
- Refuse: no `webhook-signature`; missing `webhook-id` or `webhook-timestamp`; a non-numeric timestamp; another key; an altered body, id or timestamp; a wrong version prefix; an empty or short entry; 301 s old or ahead; a stored secret that is not `whsec_` base64; no stored secret; a correct `X-Gitlab-Token` alone.
- A refused delivery makes no request to GitLab, and `deliveryId` is the signed `webhook-id`.
- One hard-coded signature vector, so a mistake shared by the code and a test helper cannot pass.
- The existing `X-Gitlab-Token` cases are replaced by these; the `registerWebhookTarget` tests go with the method.

`webhooks.int.test.ts` (real route, GitLab plugins installed, stubbed fetch for the member lookup): a signed delivery is accepted; a non-ASCII, irregularly spaced body verifies on its exact raw bytes; wrong, missing, stale and Secret-token-only deliveries get 401 with no ignored entry and no run; the same `webhook-id` twice gives one run; another connection's token is refused.

### Not provable by e2e

The reason for every entry with E2E env "—" is the human's decision to skip local e2e: the behaviour happens in the API or the plugin, which a mocked UI does not run.

- BR-23, one connection per identity: decided by the server; `connections.int.test.ts`.
- BR-27, a command starts a run under the connection's identity: `webhooks.int.test.ts` (webhook), the existing `pollEvents` cases in `board.test.ts` (polling, unchanged code) and the `mintWorkspaceToken` cases in `code.test.ts` (the run gets the connection's token). Merge request and comment authorship follow from that token; the runner behaviour is unchanged.
- BR-30, refused deliveries: the signature cases in `webhook.test.ts` and `webhooks.int.test.ts`.
- BR-31, reconnect keeps the webhook: `connections.int.test.ts` (a delivery signed with the same token is still accepted, the mode stays, the stubbed fetch sees no hook write).
- BR-33, a signed note starts a run: `webhooks.int.test.ts`, issue and merge request notes.
- BR-34, gitlab.com and self-managed: `connect.test.ts` (default and path-prefixed base, API and manage URLs) and the existing `listRepos` and `listBoards` cases.
- BR-35, the listener mode permission: the API is the authority; `projects.int.test.ts` (member and viewer 403 both ways, owner and admin 200).

Other limits:

- The mocks are not asserted against the plugin manifest: the web app may not import plugins.
- On a real GitLab, checked by hand and listed in the PR as unverified unless checked: the signing token format and length; the signature as GitLab really computes it; whether "Resend Request" re-stamps the timestamp (if not, resends older than 5 minutes are refused); checkbox and button names; what `/user` and `/personal_access_tokens/self` answer for each token kind, on which the kind check and the identity rule depend.
- The runbook: documentation, no test.

### Fakes and fixtures

- New: plugin fixtures for token self (scopes, expiry, revoked), service account, project and group bot users, project and group, with obviously fake tokens.
- Changed: `apps/web/src/mocks/dto/providers.ts`, `mocks/dto/connections.ts` and `mocks/msw/connections.ts` (passes `issuedSecret`).
- Existing: `recordedTransport`, stubbed global `fetch`, `MemorySecretStore`, fake pod, `FakeTemporalClient`, MSW.
- No network. Unit tests inject `now` for the 300 s edges; integration offsets are far from the edge.

### Security tests

- `connect`, `credentialUpdate` and webhook configuration get and replace, through the real guard and `withOrg`/RLS: allowed, 403, out of scope 404, cross-tenant, project scope.
- Role-based mock e2e (BR-9, BR-32): the lower role sees no controls. Refusal by the API is proven in the integration tests, including listener mode (BR-35): member and viewer 403 both ways.
- A refused token or signing token stores nothing. Neither is ever in responses, problem bodies, field errors or logs.
- The signature cases above. Intake of untrusted note text is unchanged. No workflow or migration change.

### Coverage risks

Sensitive floors apply to `plugins/gitlab/src/webhook.ts` (90/75, rewritten verification), `connect.ts` and `client.ts` (84/73). Package floors: plugin-gitlab 80/70, plugin-sdk 80/70, core 86.8/73.1, api 92.8/78.8, web 95.4/88.1, contracts 100/87.3, patch 80. No threshold change.

## Agent calls

- Agent call: runner, comment handling and the github.com link fix are out (ui-ux: the orchestrator's reading of the scope the human set).
- Agent call: github.com links on GitLab projects are out (business: they are project screens, not the connection).
- Agent call: identity is the project (project token), group (group token) or user (service account, personal) (business: it lets a replaced token pass).
- Agent call: no switching between Bot account and Personal access token in place (business: the identity would change).
- Agent call: extra token scopes are accepted (business: no reason recorded).
- Agent call: a token with no expiry date is accepted and shown as "Never" (business: no reason recorded).
- Agent call: the GitLab role is not checked at connect (business: no reason recorded).
- Agent call: the method ids are `bot` and `pat` (architecture: no reason recorded).
- Agent call: the stored credential stays `{token}` and expiry is display only (architecture: `mintWorkspaceToken` reads `credential.expiresAt`).
- Agent call: every refusal, including GitLab 401 and 403, is a message under the token field with one message per method (architecture: the host supports one message per field).
- Agent call: keep the Confidential comments tick and add a warning in the dialog and the runbook (architecture: the requirement asks for the tick; the fix belongs to comment handling).
- Agent call: a token GitLab rejects with 401 shows the field message, not the general refused banner (ui-ux: the requirement says a wrong token is refused with a field message).
- Agent call: a token of another account shows the existing general banner (ui-ux: unchanged, same as GitHub).
- Agent call: the stored manage link is correct per token kind and the row shows none (ui-ux: like GitHub).
- Agent call: the copy follows GitHub's wording style (ui-ux: parity with GitHub).
- Agent call: no "create token" link (ui-ux: manifest links are fixed https URLs and a self-managed GitLab has another host).
- Agent call: the warning is a plain numbered step (ui-ux: no dialog or style change needed).
- Agent call: a manifest field `issuedSecret` describes a secret the provider generates (architecture: the person pastes GitLab's value, so the dialog must not generate one).
- Agent call: a delivery timestamp may be 300 seconds off either way (business and architecture: GitLab asks for a recent timestamp and states no window).
- Agent call: a valid signing token is `whsec_` followed by base64 (business: the format is implied by GitLab's docs and no length is stated).
- Agent call: the delivery id is the signed `webhook-id` (architecture: it is stable across retries, so a replay cannot look new).
- Agent call: GitLab's `registerWebhookTarget` is removed (architecture: deprecated, never called, and it registers a secret token).
- Agent call: no new `secretShapes` entry (architecture: the signing token never reaches a run).
- Agent call: other providers keep their webhook dialog and secret (business: no reason recorded).
- Agent call: one hard-coded signature vector in the unit tests (testing: a mistake shared by the code and a test helper cannot pass).

## Open questions

- The business design says the 16 to 256 character rule no longer applies to GitLab; the architecture and UI designs keep that length check on the save request. The spec follows the latter two until the human or the business area says otherwise.
- To verify on a real GitLab (implementer or human): the signing token format and length; whether a manual resend re-stamps the timestamp; which event header internal notes arrive with; how a service account reports itself in `/user`; what token self answers for each token kind.

## E2E requirements

These rules are requirements. Each is what a user can see at the UI; the feature is done when every case below passes as an e2e spec. Derived from this spec's business rules, ADR-0104, ADR-0105, ADR-0106 and the 2026-12-04 multi-provider projects spec (copy), not from the code.

### Rules

Surface: UI (the connections screen is the outermost surface the change reaches).

| Id | Category | Rule | Source |
| --- | --- | --- | --- |
| BR-1 | conditional-display | When a project admin selects Connect on GitLab, they see a choice of Bot account or Personal access token, each with its own description and field help. | spec UI and Storybook, Connect copy |
| BR-2 | side-effect | When an admin connects Bot account with a valid service account, project or group token → the connection is listed with the account name, token kind, scopes and expiry of that kind. | spec Business rules; spec Architecture, connect.ts; spec UI and Storybook, Row details |
| BR-3 | side-effect | When an admin connects a valid personal access token → the connection is listed under the person's username with token kind, scopes and expiry. | spec Business rules; spec UI and Storybook, Row details |
| BR-4 | validation | When the token kind does not match the method → nothing saved; message on the token field. | spec Business rules; spec Architecture, connect.ts |
| BR-5 | validation | When the token lacks `api` or `write_repository` → nothing saved; token field message names the required scopes. | spec Business rules, Limits and validation |
| BR-6 | validation | When the token is expired, revoked or unknown to GitLab → nothing saved; message on the token field. | spec Business rules, Limits and validation |
| BR-7 | state-transition | When an admin reconnects with a new token of the same project, group or account → saved, connection healthy, project settings and user mappings kept. | spec Business rules, States; ADR-0105 |
| BR-8 | validation | When the new token is for another project, group or account → refused; the old token stays. | spec Business rules, States; spec UI and Storybook, User flows |
| BR-9 | permission | When a member or viewer tries to connect or reconnect → refused. | spec Business rules, Actors; ADR-0104 |
| BR-10 | state-transition | When the token expires or is revoked and the desk next uses it → the connection shows needs reconnect. | spec Business rules, States; ADR-0105; 2026-12-04 multi-provider spec, Copy |
| BR-22 | feedback-state | When GitLab does not answer during connect → nothing saved; the dialog says GitLab did not answer. | spec Business rules, Edge cases |
| BR-23 | persistence | When the same bot, project, group or person is connected again in a project → the one connection is updated, no second row. | spec Business rules, Edge cases; ADR-0105 |
| BR-24 | conditional-display | When an admin reconnects → the dialog opens on the method the connection was made with. | spec UI and Storybook, User flows |
| BR-27 | side-effect | When a mapped Developer comments a command on a project connected either way → a run starts as before and its comments and MR show the connection's identity. | spec Business rules; ADR-0106 |
| BR-28 | feedback-state | When an admin opens Configure webhook on a GitLab connection → the Webhook URL is the only copy box, there is a field to paste the signing token, and numbered steps say to add the webhook in GitLab, generate the signing token there, tick Comments and Confidential comments under Trigger, and enable SSL verification. | spec UI and Storybook, Webhook dialog copy |
| BR-29 | state-transition | When an admin saves the signing token GitLab generated → the Webhook mode can be chosen for the sides that use the connection (before that it cannot). | spec Business rules; ADR-0106 |
| BR-30 | validation | When a delivery has no signature, a signature that does not match the saved signing token, or an old timestamp → it is refused and no run starts; a Secret token alone is not accepted. | spec Business rules, Limits and validation; spec Architecture, Verification |
| BR-31 | persistence | When an admin reconnects with a new access token → the Webhook URL, saved signing token and Webhook mode stay; nothing is changed in GitLab. | spec Business rules, Lifecycle |
| BR-32 | permission | When a member or viewer tries to view or save the webhook configuration → refused. | spec Business rules, Actors; ADR-0104 |
| BR-33 | side-effect | When the webhook is set up as instructed and a mapped Developer comments a command on an issue or merge request → a run starts at once. | spec Business rules; ADR-0106 |
| BR-34 | happy-path | When an admin connects with either method on gitlab.com or on a self-managed GitLab → the connection is saved, its details are those of that GitLab, and its repositories and boards can be chosen. | spec Business rules, Limits and validation; spec Architecture |
| BR-35 | permission | When someone switches a project's side to Webhook or back → only a role with `project:update` on that project can (owner, admin); a member or viewer is refused. | spec Business rules, Tenancy and permission; ADR-0104 |
| BR-36 | feedback-state | When an admin opens Configure webhook on a GitLab connection → a warning says that with Confidential comments ticked, a command in an internal note gets a reply visible to everyone who can see the issue or merge request. | spec UI and Storybook, Webhook dialog copy; spec Architecture, Internal notes |
| BR-37 | validation | When the admin saves a value that is not a GitLab signing token → nothing is saved and the signing token field shows a message. | spec Business rules, Limits and validation; spec UI and Storybook, Webhook dialog copy |
| BR-38 | feedback-state | When an admin opens Configure webhook on a GitLab connection → it says the signing token needs GitLab 19.1 or later, and that older GitLab uses Polling. | spec UI and Storybook, Webhook dialog copy |

### Test cases

Terms used below. "Connections screen" is `/o/<org>/p/<project>/desk/connections`; "setup screen" is `/o/<org>/p/<project>/desk/setup` (spec ## Architecture, Runbook). "Admin" is a project admin. Every case runs on mocked data only (spec ## Testing, the human's decision): it proves what the screens show for a given mocked answer. Which token causes that answer, and what the server stores, is proved below the UI. All tokens are fake. "Nothing is saved" is observed by closing the dialog and seeing no new row or no changed row.

#### BR-1: Method choice on Connect

| Case | Type | Env | Given | Steps | Expected |
| ---- | ---- | --- | ----- | ----- | -------- |
| TC-1.1 | positive | mock | Admin; no GitLab connection | 1. Open the connections screen 2. Press **Connect** on the GitLab card | Dialog "Connect GitLab" asks "How should Agent Desk connect?" with "Bot account", described "Agent Desk acts as a bot. Comments and merge requests show the bot's name. Use a service account token, or a project or group access token.", and "Personal access token", described "Agent Desk acts as you. Comments and merge requests show your login." |
| TC-1.2 | positive | mock | Admin; GitLab method choice open | 1. Choose **Bot account** 2. Press **Continue** | One masked required field "Access token" with help "Needs the api and write_repository scopes. Give a project or group token the Developer role." followed by "Stored encrypted. It is never shown again." |
| TC-1.3 | positive | mock | Admin; GitLab method choice open | 1. Choose **Personal access token** 2. Press **Continue** | One masked required field "Personal access token" with help "Needs the api and write_repository scopes." followed by "Stored encrypted. It is never shown again." |
| TC-1.4 | negative | mock | Admin; the "Bot account" field step is open and empty | 1. Press **Connect** | The field shows "Enter the Access token."; the dialog stays open and no connection is added |

#### BR-2: Bot account connect

| Case | Type | Env | Given | Steps | Expected |
| ---- | ---- | --- | ----- | ----- | -------- |
| TC-2.1 | positive | mock | Admin; no GitLab connection; the mocked API accepts the token and returns a service account connection (`desk-service`, scopes `api`, `write_repository`, expiry 2027-12-12) | 1. Press **Connect** on GitLab 2. Choose **Bot account**, **Continue** 3. Paste a token 4. Press **Connect** | Toast "Connected GitLab."; one row named `desk-service` with "Token: Service account token", "Scopes: api, write_repository" (both scopes listed) and "Expires: 12 Dec 2027" |
| TC-2.2 | positive | mock | Admin; no GitLab connection; the mocked API accepts the token and returns a project token connection (`acme/shop`, both scopes, expiry 2027-12-12) | 1. Press **Connect** on GitLab 2. Choose **Bot account**, **Continue** 3. Paste a token 4. Press **Connect** | Toast "Connected GitLab."; the row is named `acme/shop` and shows "Token: Project access token", both scopes and "Expires: 12 Dec 2027" |
| TC-2.3 | positive | mock | Admin; no GitLab connection; the mocked API accepts the token and returns a group token connection (`acme`, both scopes, expiry 2027-12-12) | 1. Press **Connect** on GitLab 2. Choose **Bot account**, **Continue** 3. Paste a token 4. Press **Connect** | Toast "Connected GitLab."; the row is named `acme` and shows "Token: Group access token", both scopes and "Expires: 12 Dec 2027" |
| TC-2.4 | boundary | mock | Admin; no GitLab connection; the mocked API accepts the token and returns a service account connection with both scopes and no expiry date | 1. Press **Connect** on GitLab 2. Choose **Bot account**, **Continue** 3. Paste a token 4. Press **Connect** | The connection is listed and its row shows "Expires: Never" |

#### BR-3: Personal access token connect

| Case | Type | Env | Given | Steps | Expected |
| ---- | ---- | --- | ----- | ----- | -------- |
| TC-3.1 | positive | mock | Admin; no GitLab connection; the mocked API accepts the token and returns a personal token connection (`jdoe`, both scopes, expiry 2027-12-12) | 1. Press **Connect** on GitLab 2. Choose **Personal access token**, **Continue** 3. Paste a token 4. Press **Connect** | Toast "Connected GitLab."; the row is named `jdoe` and shows "Token: Personal access token", both scopes and "Expires: 12 Dec 2027"; the row has no "as <login>" text |
| TC-3.2 | boundary | mock | Admin; no GitLab connection; the mocked API accepts the token and returns a personal token connection with both scopes and no expiry date | 1. Press **Connect** on GitLab 2. Choose **Personal access token**, **Continue** 3. Paste a token 4. Press **Connect** | The connection is listed and its row shows "Expires: Never" |

#### BR-4: Token kind does not match the method

| Case | Type | Env | Given | Steps | Expected |
| ---- | ---- | --- | ----- | ----- | -------- |
| TC-4.1 | negative | mock | Admin; "Bot account" field step; the mocked API refuses the token field | 1. Paste a token 2. Press **Connect** | Under the token field: "Paste a service account, project or group access token with the api and write_repository scopes that has not expired."; the field is cleared and the dialog stays open |
| TC-4.3 | negative | mock | Admin; "Personal access token" field step; the mocked API refuses the token field | 1. Paste a token 2. Press **Connect** 3. Close the dialog | Under the token field, before closing: "Paste your own personal access token with the api and write_repository scopes that has not expired."; after closing, no GitLab row is listed |
| TC-4.6 | positive | mock | Admin; "Bot account" field step; the mocked API refuses the first token and accepts the second as a project token | 1. Paste a token, press **Connect** 2. Paste another token 3. Press **Connect** | The message shown after step 1 is gone; toast "Connected GitLab." and one row with "Token: Project access token" |

#### BR-5: Missing scope

| Case | Type | Env | Given | Steps | Expected |
| ---- | ---- | --- | ----- | ----- | -------- |
| TC-5.1 | negative | mock | Admin; "Personal access token" field step; the mocked API refuses the token field | 1. Paste a token 2. Press **Connect** | Under the field: "Paste your own personal access token with the api and write_repository scopes that has not expired."; the message names both required scopes |
| TC-5.6 | boundary | mock | Admin; no GitLab connection; the mocked API accepts the token and returns a project token connection with scopes `api`, `write_repository` and `read_user` | 1. Press **Connect** on GitLab 2. Choose **Bot account**, **Continue** 3. Paste a token 4. Press **Connect** | The connection is listed and the row's "Scopes:" lists all three |

#### BR-6: Expired, revoked or unknown token

| Case | Type | Env | Given | Steps | Expected |
| ---- | ---- | --- | ----- | ----- | -------- |
| TC-6.1 | negative | mock | Admin; "Bot account" field step; the mocked API refuses the token field | 1. Paste a token 2. Press **Connect** | The Bot account message under the field, not a general banner; the field is cleared |
| TC-6.3 | negative | mock | Admin; "Personal access token" field step; the mocked API refuses the token field | 1. Paste a token 2. Press **Connect** | Under the field: "Paste your own personal access token with the api and write_repository scopes that has not expired."; no general banner; the field is cleared and the dialog stays open |
| TC-6.6 | positive | mock | Admin; no GitLab connection; the mocked API accepts the token and returns a project token connection with both scopes that expires one month from today | 1. Press **Connect** on GitLab 2. Choose **Bot account**, **Continue** 3. Paste a token 4. Press **Connect** | The connection is listed and the row shows that expiry date |

#### BR-7: Reconnect with a new token of the same identity

Project settings and user mappings being kept is proved by `connections.int.test.ts`, not by these cases (spec ## Testing).

| Case | Type | Env | Given | Steps | Expected |
| ---- | ---- | --- | ----- | ----- | -------- |
| TC-7.1 | positive | mock | Admin; a mocked bot connection `acme/shop`; the mocked API accepts the new token with a later expiry | 1. Press **Reconnect** on the row 2. Paste a token 3. Press **Connect** | A reconnect success toast; still one row named `acme/shop`, "Working", showing the new expiry |
| TC-7.4 | positive | mock | Admin; a mocked personal token connection `jdoe`; the mocked API accepts the new token with a later expiry | 1. Press **Reconnect** on the row 2. Paste a token 3. Press **Connect** | A reconnect success toast; still one row named `jdoe`, "Working", showing the new expiry |
| TC-7.5 | state | mock | Admin; a mocked GitLab connection showing "Needs reconnect"; the mocked API accepts the new token | 1. Press **Reconnect** on the row 2. Paste a token 3. Press **Connect** | The row goes from "Needs reconnect" to "Working" |

#### BR-8: New token of another identity

| Case | Type | Env | Given | Steps | Expected |
| ---- | ---- | --- | ----- | ----- | -------- |
| TC-8.1 | negative | mock | Admin; a mocked bot connection `acme/shop`; the mocked API refuses the new token as another account | 1. Press **Reconnect** on the row 2. Paste a token 3. Press **Connect** | Banner "Check the details and try again."; after closing the dialog the row still reads `acme/shop` with its old expiry |
| TC-8.3 | negative | mock | Admin; a mocked personal token connection `jdoe`; the mocked API refuses the new token as another account | 1. Press **Reconnect** on the row 2. Paste a token 3. Press **Connect** | The same banner; after closing the dialog the row still reads `jdoe` with its old expiry |
| TC-8.5 | state | mock | Admin; a mocked bot connection; the mocked API refuses the token field (a personal token in the bot field) | 1. Press **Reconnect** on the row 2. Paste a token 3. Press **Connect** | Under the field: "Paste a service account, project or group access token with the api and write_repository scopes that has not expired."; after closing the dialog the row is unchanged and still shows its bot token kind |
| TC-8.7 | positive | mock | Admin; a mocked bot connection; the mocked API refuses the first token as another account and accepts the second | 1. Press **Reconnect** 2. Paste a token, press **Connect** 3. Paste another token 4. Press **Connect** | The banner shown after step 2 is gone; a success toast; one row with the same name and the new expiry |

#### BR-9: Lower roles cannot connect or reconnect

| Case | Type | Env | Given | Steps | Expected |
| ---- | ---- | --- | ----- | ----- | -------- |
| TC-9.1 | permission | mock | Signed in as a member of the project | 1. Open the connections screen | The permission-denied state is shown; there is no **Connect** and no **Reconnect** control |
| TC-9.2 | permission | mock | Signed in as a viewer of the project | 1. Open the connections screen | The permission-denied state is shown; there is no **Connect** and no **Reconnect** control |
| TC-9.7 | positive | mock | Signed in as the org owner; no GitLab connection; the mocked API accepts both tokens | 1. Open the connections screen 2. Connect a token through **Bot account** 3. Press **Reconnect** and paste another token 4. Press **Connect** | Both succeed; one row with the new expiry |

#### BR-10: Token expires or is revoked

| Case | Type | Env | Given | Steps | Expected |
| ---- | ---- | --- | ----- | ----- | -------- |
| TC-10.1 | state | mock | Admin; mocked GitLab connection that needs reconnect | 1. Open the connections screen | The row shows "Needs reconnect", "GitLab no longer accepts this connection. Reconnect it to keep runs starting." and a **Reconnect** control |
| TC-10.5 | negative | mock | Admin; a mocked healthy GitLab connection | 1. Open the connections screen | The row shows "Working"; "Needs reconnect" and the reconnect message of TC-10.1 are not shown |

#### BR-22: GitLab does not answer during connect

| Case | Type | Env | Given | Steps | Expected |
| ---- | ---- | --- | ----- | ----- | -------- |
| TC-22.1 | negative | mock | Admin; "Bot account" field step; the mocked API reports the provider unavailable | 1. Paste a token 2. Press **Connect** | The dialog shows a message that GitLab did not answer; it stays open with no token field error; no row is added |
| TC-22.4 | positive | mock | Admin; "Bot account" field step; the mocked API reports the provider unavailable once, then accepts | 1. Paste a token, press **Connect** 2. Paste the token again if the field is empty 3. Press **Connect** | Toast "Connected GitLab." and one row |

#### BR-23: One connection per identity in a project

Not e2e: the human's decision to skip local e2e, and a mocked UI does not run the server that decides this; proved by integration, `connections.int.test.ts` (spec ## Testing).

#### BR-24: Reconnect opens on the saved method

| Case | Type | Env | Given | Steps | Expected |
| ---- | ---- | --- | ----- | ----- | -------- |
| TC-24.1 | positive | mock | Admin; mocked bot connection | 1. Press **Reconnect** on the row | The dialog opens on the field "Access token" with the Bot account help |
| TC-24.2 | positive | mock | Admin; mocked personal token connection | 1. Press **Reconnect** on the row | The dialog opens on the field "Personal access token" |

#### BR-27: A command starts a run under the connection's identity

Not e2e: the human's decision to skip local e2e, and a mocked UI does not run the run start or the connection's identity; proved by unit and integration, `code.test.ts`, `board.test.ts` (`pollEvents`) and `webhooks.int.test.ts` (spec ## Testing).

#### BR-28: Configure webhook on GitLab

| Case | Type | Env | Given | Steps | Expected |
| ---- | ---- | --- | ----- | ----- | -------- |
| TC-28.1 | positive | mock | Admin; a mocked GitLab connection with no signing token | 1. Open the row menu 2. Choose **Configure webhook** | Lead "Webhooks are set up by hand. Put these values in GitLab, then paste the signing token here."; under "Put these in GitLab" the only copy box is "Webhook URL" |
| TC-28.2 | positive | mock | The dialog of TC-28.1 is open | 1. Read the field below the steps | A masked field "Signing token" with help "The token you generated in GitLab. It starts with whsec_."; there is no Generate control and no Copy secret control |
| TC-28.3 | positive | mock | The dialog of TC-28.1 is open | 1. Read the numbered steps | Steps in order: (2) "Select Generate signing token and copy the token. GitLab shows it only once." (3) "Under Trigger, tick Comments and Confidential comments." (4) "Under SSL verification, tick Enable SSL verification." (5) "Save the webhook in GitLab, then paste the signing token below and select Save." Step 1 and step 6 are present (TC-38.1, TC-36.1) |
| TC-28.4 | negative | mock | Admin; a mocked GitHub connection | 1. Open its row menu 2. Choose **Configure webhook** | The dialog is the one used today, with "Webhook secret" and a Generate control, and no "Signing token" field |
| TC-28.5 | negative | mock | Admin; a mocked GitLab connection whose webhook configuration fails to load | 1. Choose **Configure webhook** | A load error is shown; the line "Put these values in GitLab, then save your secret here." is not shown |

#### BR-29: Saving the signing token allows Webhook mode

| Case | Type | Env | Given | Steps | Expected |
| ---- | ---- | --- | ----- | ----- | -------- |
| TC-29.1 | state | mock | Admin; a mocked project on a GitLab connection with no signing token | 1. Open the setup screen | Webhook mode cannot be chosen for the GitLab sides |
| TC-29.3 | state | mock | Admin; a mocked project whose repository and board use one GitLab connection with no signing token | 1. Choose **Configure webhook** on the connection row, paste `whsec_c2lnbmluZy1rZXktZm9yLXRlc3Rz`, press **Save** 2. Go to the setup screen 3. Choose Webhook and save | Toast "Webhook configured for GitLab."; Webhook can be chosen for both sides and is shown as saved |
| TC-29.4 | negative | mock | Admin; a mocked project on a GitLab connection with no signing token | 1. Choose **Configure webhook**, enter `not-a-signing-token`, press **Save** 2. Close the dialog and go to the setup screen | Webhook mode still cannot be chosen |

#### BR-30: Refused deliveries

Not e2e: the human's decision to skip local e2e, and a mocked UI does not run delivery verification; proved by unit and integration, `webhook.test.ts` and `webhooks.int.test.ts` (spec ## Testing).

#### BR-31: Reconnect keeps the webhook set up

Not e2e: the human's decision to skip local e2e, and a mocked UI does not run what the server keeps or sends to GitLab; proved by integration, `connections.int.test.ts` (spec ## Testing).

#### BR-32: Lower roles cannot view or save the webhook configuration

| Case | Type | Env | Given | Steps | Expected |
| ---- | ---- | --- | ----- | ----- | -------- |
| TC-32.1 | permission | mock | Signed in as a member of the project | 1. Open the connections screen | The permission-denied state is shown; there is no **Configure webhook** control |
| TC-32.2 | permission | mock | Signed in as a viewer of the project | 1. Open the connections screen | The permission-denied state is shown; there is no **Configure webhook** control |
| TC-32.7 | positive | mock | Admin; a mocked GitLab connection with a saved signing token | 1. Choose **Configure webhook** on its row | The dialog opens with the "Webhook URL", the numbered steps and "A signing token is saved. Paste a new one to replace it."; the "Signing token" field is empty |

#### BR-33: A signed note starts a run at once

Not e2e: the human's decision to skip local e2e, and a mocked UI does not run webhook intake; proved by integration, `webhooks.int.test.ts` (spec ## Testing).

#### BR-34: gitlab.com and self-managed

Not e2e: the human's decision to skip local e2e, and a mocked UI does not run the plugin's GitLab calls; proved by unit, `connect.test.ts`, `code.test.ts` (`listRepos`) and `board.test.ts` (`listBoards`) (spec ## Testing).

#### BR-35: Who may switch the listener mode

Not e2e: the human's decision to skip local e2e, and a mocked UI does not run the API permission check; proved by integration, `apps/api/test/projects.int.test.ts` (spec ## Testing).

#### BR-36: Internal note warning

| Case | Type | Env | Given | Steps | Expected |
| ---- | ---- | --- | ----- | ----- | -------- |
| TC-36.1 | positive | mock | Admin; a mocked GitLab connection | 1. Choose **Configure webhook** | Step 6 reads "Warning: with Confidential comments ticked, a command in an internal note gets a reply that everyone who can see the issue or merge request can read." |
| TC-36.2 | negative | mock | Admin; a mocked GitHub connection | 1. Choose **Configure webhook** | No such warning is shown |

#### BR-37: A value that is not a signing token

Each case starts in the **Configure webhook** dialog of a GitLab connection. "The format error" is "This is not a GitLab signing token. Paste the token GitLab generated; it starts with whsec_."

| Case | Type | Env | Given | Steps | Expected |
| ---- | ---- | --- | ----- | ----- | -------- |
| TC-37.1 | negative | mock | No signing token saved | 1. Enter a 40-character value without the `whsec_` prefix 2. Press **Save** | The format error under "Signing token"; the typed value stays; no success toast and the dialog stays open |
| TC-37.2 | negative | mock | No signing token saved | 1. Enter `whsec_` followed by `not*base64!!` 2. Press **Save** | The format error; the value stays |
| TC-37.3 | negative | mock | No signing token saved | 1. Leave the field empty 2. Press **Save** | The format error |
| TC-37.4 | boundary | mock | No signing token saved | 1. Enter `whsec_` + "A" × 9 (15 characters) 2. Press **Save** | The format error |
| TC-37.5 | boundary | mock | No signing token saved | 1. Enter `whsec_` + "A" × 10 (16 characters) 2. Press **Save** | Toast "Webhook configured for GitLab." |
| TC-37.6 | boundary | mock | No signing token saved | 1. Enter `whsec_` + "A" × 250 (256 characters) 2. Press **Save** | Toast "Webhook configured for GitLab." |
| TC-37.7 | boundary | mock | No signing token saved | 1. Enter `whsec_` + "A" × 251 (257 characters) 2. Press **Save** | The format error |
| TC-37.9 | negative | mock | A signing token is already saved (mocked) | 1. Enter `not-a-signing-token` and press **Save** 2. Close the dialog and open it again | After step 1 the format error; after reopening, the dialog still says "A signing token is saved. Paste a new one to replace it." |
| TC-37.10 | positive | mock | No signing token saved | 1. Paste `whsec_c2lnbmluZy1rZXktZm9yLXRlc3Rz` 2. Press **Save** 3. Reopen the dialog | Toast "Webhook configured for GitLab."; the dialog says "A signing token is saved. Paste a new one to replace it." |

#### BR-38: GitLab version note

| Case | Type | Env | Given | Steps | Expected |
| ---- | ---- | --- | ----- | ----- | -------- |
| TC-38.1 | positive | mock | Admin; a mocked GitLab connection | 1. Choose **Configure webhook** | Step 1 reads "In GitLab 19.1 or later, open your project's Settings > Webhooks, add a webhook and paste the Webhook URL into URL. On an older GitLab, use Polling." |
| TC-38.2 | negative | mock | Admin; a mocked GitHub connection | 1. Choose **Configure webhook** | No GitLab version text is shown |

### Open questions

- Q1 (BR-7, TC-7.1): the spec says a reconnect shows "the toast as today" and gives no text. Until answered, the case asserts only that a success toast is shown.
- Q2 (BR-22, TC-22.1): the exact text of the existing "did not answer" message is not stated. Until answered, the cases assert that the dialog says GitLab did not answer.
- Q3 (BR-9, TC-9.1; BR-32, TC-32.1): the wording of the connections screen's permission-denied state is not stated. Until answered, the cases assert that state and the absence of the controls.
- Q4 (BR-29, TC-29.1): the listener mode controls and how an unavailable Webhook option looks are not named. Until answered, the cases describe them by purpose.
- Q5 (BR-28, TC-28.5): the spec says the old lead line in the loading and load-error states must be corrected but gives no new text. Until answered, the case asserts only that the old line is absent.
- Q6 (BR-37, TC-37.4 to TC-37.7): the spec's own open question says the business design drops the 16 to 256 character rule for GitLab while the architecture and UI designs keep it. Until answered, the cases follow the spec and keep it.
