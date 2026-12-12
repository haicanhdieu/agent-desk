<!-- dev-plan: kind=spec id=trello-connect-flow rev=4 hash=22ad14d44011 source=issue#469 -->
# Trello connect flow design

Status: draft. Sensitive paths: webhooks (create, remove and signature check of Trello webhooks), secrets/tokens (API key, token and secret in the SecretStore), RLS/withOrg (new project routes). No migration.
Source: issue #469

## Summary

A project admin cannot tell where the Trello API key, token and secret come from, and a refused connect does not say which value Trello refused. The Connect dialog now shows the allowed origin, says where each value comes from, offers a "Create token on Trello" link, and names the refused value where it can be told. Each project connects with its own key, token and secret (the deployment-wide `TRELLO_API_KEY` and `TRELLO_API_SECRET` are removed). Agent Desk creates and removes the board's Trello webhook from the existing Configure webhook dialog, which gains a create and remove body drawn from plugin data, and connecting creates no webhook. `apps/web` names no provider: every provider sentence comes from the plugin manifest.

## Business rules

Confirmed by the human at planning time.

### Goal

A project admin connects Trello with their own key, token and secret knowing where each comes from, learns why a connect is refused, and creates and removes the board webhook from Agent Desk.

### Actors

| Actor | May do |
| ----- | ------ |
| Project admin (project-level `connection:create`) | Connect, reconnect, disconnect, open Configure webhook, create and remove the webhook, change the board mode |
| Other project roles (member, viewer) | Nothing here: no menu item, 403 on the routes |
| User of another org or project | Nothing: 404 |
| Trello (outside party) | Sends signed deliveries; a commenter starts runs only if mapped (ADR-0051) |

### Rules

Surface: UI (a project admin works from the Connections page and its dialogs; the outermost surface this change reaches).

| Id | Category | Rule |
| -- | -------- | ---- |
| BR-1 | conditional-display | When an admin opens Connect or Reconnect for Trello, they see the allowed origin (scheme and host, no path) with a Copy button. |
| BR-2 | conditional-display | When the dialog is open, API key, API token and API secret each say where to find it, and the token help says the Secret is not the token. |
| BR-3 | feedback-state | When valid values are submitted, the connection is Working, its boards are pickable, and no webhook is created. |
| BR-4 | feedback-state | When Trello refuses, nothing is saved and the dialog names the refused value (API key, or API token when the key alone is accepted); it says "key or token" when it cannot be told. |
| BR-5 | validation | When key, token or secret is empty, the admin sees a field error and nothing is saved. |
| BR-6 | persistence | The secret field is masked, required on Connect and Reconnect, and never shown again. |
| BR-8 | conditional-display | When Configure webhook is opened and none exists, the dialog shows Board, Webhook URL with copy, "listens for card comments", Not created, Cancel and Create webhook. |
| BR-9 | conditional-display | When one exists for the current board, the dialog shows Active on Trello, read-only, with Remove from Trello and Close; never a second one for that board. |
| BR-10 | state-transition | When Create succeeds, the webhook is Active, the mode stays Polling, and Webhook becomes selectable. |
| BR-11 | state-transition | When no webhook is created, Webhook cannot be selected (the API refuses). |
| BR-12 | state-transition | When the admin clicks Remove, they must confirm; confirm deletes it at Trello, shows Not created and sets the board to Polling; cancel changes nothing. |
| BR-13 | persistence | When a webhook was deleted in Trello, the next open shows Not created, and a Webhook board shows the Switch to polling warning. |
| BR-14 | side-effect | When the connection is disconnected, its webhook is removed at Trello. |
| BR-15 | conditional-display | When the board is changed or cleared and a webhook is left on the old board, the dialog shows it with its own Remove; Create stays available for a new board; removing the old one leaves the current webhook and mode alone. |
| BR-16 | feedback-state | When no board is picked, the dialog says so and Create is not possible. |
| BR-17 | feedback-state | When Trello refuses the key or token on create, the dialog says so. |
| BR-18 | feedback-state | When the connection has no secret stored, the dialog says the signing secret is not set. |
| BR-19 | feedback-state | When Trello cannot reach the server, the dialog says so. |
| BR-20 | permission | Without `connection:create` there is no menu item, and view, create and remove answer 403. |
| BR-21 | permission | For another org or project, the same calls answer 404. |
| BR-22 | side-effect | On a Webhook board, a /command comment signed with the connection's secret starts a run; a wrong signature starts none. |
| BR-23 | state-transition | A connection with no key of its own shows Needs reconnect. |
| BR-25 | side-effect | On a Polling board, a /command comment starts a run with no webhook. |
| BR-26 | feedback-state | When Trello does not answer on Connect, the dialog says so, not "refused". |
| BR-27 | navigation | When an API key is typed, "Create token on Trello" opens Trello's approval page for that key, read and write, no expiry. |
| BR-29 | feedback-state | When Remove fails, the admin sees an error, the webhook is still Active and the mode is unchanged. |
| BR-30 | feedback-state | When the status check fails, the dialog shows a load error with Try again, never Not created. |
| BR-31 | side-effect | When Trello is unreachable on Disconnect, the connection still disconnects. |
| BR-32 | state-transition | When the board is changed on a Webhook board, it shows Polling. |
| BR-33 | state-transition | When a reconnect succeeds with a new token or API key while a webhook exists, the webhook is removed, the board is Polling and the dialog shows Not created. |
| BR-34 | persistence | When a reconnect uses the same key and token (new secret), the webhook and mode are kept. |
| BR-35 | state-transition | When Remove is clicked on a webhook already deleted in Trello (found missing before the delete, or Trello answers not found on the delete), the admin sees the notice "This webhook was already deleted in Trello", the dialog shows Not created, the board mode is unchanged and a Webhook board shows Switch to polling; no error and no success toast. |
| BR-36 | conditional-display | When Reconnect opens while a webhook exists, the dialog says a new key or token removes it and sets Polling. |
| BR-37 | conditional-display | When the admin clears the board while a webhook exists, the confirmation says the webhook stays on Trello and where to remove it. |
| BR-38 | conditional-display | The Disconnect confirmation says the webhook is also removed from Trello, and to delete it there if Trello cannot be reached. |

BR-7 and BR-24 were dropped and are not reused.

BR-1, BR-2, BR-8, BR-9, BR-12, BR-27 and BR-35 to BR-38 describe what a Trello admin sees. That text and those links come from the Trello plugin's data and the generic dialog; none of it is written in provider code in `apps/web`. There is one Configure webhook dialog for every provider (the one GitHub uses); it shows the create and remove body when the plugin declares a managed webhook, and GitHub's manual dialog behaves as before.

### Not observable

None.

### States

- Connecting creates no webhook. A board's mode can be Webhook only after the webhook is created; creating does not switch the mode; Remove sets Polling.
- Agent call: changing the board sets it to Polling, and Webhook is not selectable until the dialog confirms a webhook for the new board (business: aligned with architecture).
- Agent call: a webhook found deleted at Trello makes Webhook not ready, leaves the saved mode unchanged, and shows the existing "Switch to polling" warning of the webhook-config spec (BR-10 there) (business: keeps the existing warning).
- Agent call: a Polling switch removes nothing; Remove from Trello deletes the webhook only, and the secret stays because it belongs to the connection (business: T1).
- Reconnect with a new token (T7): the old webhook is removed while the old token is still stored, and the board is set to Polling. Agent call: a new API key is treated the same (business: it brings a new token).
- Agent call: removal happens only after the new values are accepted; a refused reconnect changes nothing; a failed removal does not block the reconnect (business: the old token is often already revoked). Same key and token (only the secret fixed): webhook and mode kept.

### Limits and validation

- API key, API token and API secret are each required, trimmed, 16384 characters at most (the existing connect-form checks in `connections.service` and `ProjectConnectFormRequest`).
- T9: no length or shape check on the secret; any non-empty value is accepted.
- The secret and token are masked and never shown again. The secret cannot be checked with Trello: a wrong secret makes deliveries fail, and the fix is Reconnect.
- Agent call: the allowed origin is the origin of `PUBLIC_ORIGIN` (scheme, host, port) (business: the one origin Agent Desk serves).
- Agent call: "Create token on Trello" is offered only once an API key is typed, and the link carries the key only (business: the key is public, the token is never put in a link).

### Edge cases

- Create when one exists for that URL and board: Active, no duplicate (ADR-0050).
- Create fails: Not created with the reason (no board, refused key or token, secret not set, Trello cannot reach the server).
- Agent call: when Remove fails, the admin sees an error and nothing changes (business).
- Remove on an already deleted webhook: BR-35 (T10 with the human's revision for conflicts A and B).
- Agent call: Disconnect with Trello unreachable or the token revoked completes and logs by id, as a failed secret delete does (business).
- Disconnect refused for runs in progress (existing 409): the webhook is not removed.
- Status check fails on open: load error with Try again, never "Not created".
- Project deletion leaves the webhook at Trello (T8).
- Old-board webhook: shown and removable with a confirmation; removing it leaves the current board's webhook and mode alone; creating on the new board is not blocked (T6).
- Agent call: clearing the board counts as a board change: the webhook stays at Trello and is shown in the dialog (business).

### Tenancy and permission

Connect, reconnect, disconnect, Configure webhook, Create, Remove and mode change need project-level `connection:create` (ADR-0036, ADR-0052). Connection and project scope go through `withOrg`. Provider calls use only this connection's credential, and only webhooks with this connection's callback URL are shown or removed. Key, token and secret live in the SecretStore only. Agent call: "project secrets" means the connection's own secret entry, not project env vars or secrets (ADR-0038) (business). The signature is checked in constant time before any side effect.

### Lifecycle, compatibility and side effects

- Connect, create and remove are audited without secret values. Disconnect deletes all three values. Reconnect replaces all three, and the same Trello account is required (the existing upsert in `connections.service`).
- `TRELLO_API_KEY` and `TRELLO_API_SECRET` are removed.
- T2: no upgrade step and no migration of Trello rows (the human: there is no Trello usage yet).
- Agent call: a connection with no key of its own shows Needs reconnect. One with key and token but no secret keeps polling; Create webhook says the secret is not set; Reconnect fixes it (business).
- The Trello webhook tip, manual API steps, `connect-trello.md`, `platform-setup.md` and `.env.example` change.
- Webhooks are created and deleted at Trello; the board is set to Polling on Remove or a board change; comments are posted as the token's owner. Agent call: the bot-account recommendation goes in the runbook only (business).
- Existing decisions amended: ADR-0050 and ADR-0053 (Agent Desk never creates or removes webhooks) get an exception recorded; ADR-0053 and webhook-config spec BR-1 (no webhook secret on a connect form) are amended by T1, and its BR-19 (Trello manual API steps) is replaced; ADR-0051 (`TRELLO_API_*` stay) is amended; ADR-0045 gets an amendment "web stays provider-agnostic".
- Agent call: one dialog for all providers; its behaviour differs only by plugin data (business: the human's isolation rule).

### Out of scope

- Triggers other than `/command` comments (card moved, label added, PR events).
- A run started from a card reading the card's text.
- The GitHub webhook dialog does not change.

## Architecture

Confirmed by the human at planning time.

### Overview

```mermaid
flowchart LR
    subgraph web["apps/web"]
        CD["ConnectDialog"]:::changed
        WCD["WebhookConfigDialog (one, data driven)"]:::changed
        DD["DisconnectDialog"]:::changed
    end
    subgraph api["apps/api"]
        CS["ConnectionsService"]:::changed
        WR["POST/DELETE /projects/:projectId/webhooks"]:::new
        PR["GET /api/providers"]:::changed
        IN["Webhook intake"]
    end
    subgraph core["packages/core and plugin-sdk"]
        SDK["Plugin SDK 2.3.0 webhookAdmin"]:::new
        SS["SecretStore"]
    end
    subgraph plug["plugins"]
        TR["plugins/trello"]:::changed
        FB["fake-board"]:::changed
    end
    PG[("Postgres")]
    TRL(["Trello REST"])
    CD --> CS
    WCD --> WR
    DD --> CS
    CD --> PR
    CS --> SDK
    WR --> SDK
    SDK --> TR
    TR -->|"check, list, create, delete webhook"| TRL
    TRL -->|"signed delivery"| IN
    CS --> SS
    CS --> PG
    WR --> PG
    classDef new fill:#cfe8cf
    classDef changed fill:#fdebc8
```

Pieces by layer: DTOs and routes in `packages/contracts`; the generic webhook-admin seam and connect field help in `packages/plugin-sdk`; the host in `packages/core`; routes and services in `apps/api`; Trello specifics in `plugins/trello`; dialogs in `apps/web`. Provider specifics stay in `plugins/trello`; generic code says connection, board and webhook. `apps/web` holds no provider name, flow or wording: it branches on data in `ProviderDto` and `WebhookConfigurationDto` (`config.managed`, `field.help`, `field.link`, `method.origin`, `method.messages`), never on a provider id or name (AGENTS.md rule 3, architecture.md §3, ADR-0045 "web -> contracts only"). No worker or runner code changes. Agent call: the board and mode stay on the existing board screens, and the Connect dialog only connects (architecture: keeps the change small).

### Data model

Migration: No schema change.

Agent call: no schema change and no migration (architecture). `connections.webhook_configured_at` means, for a managed provider, "the webhook exists on the project's current board". `webhook_targets` stays unused (ADR-0053). T2: nothing is done for old rows; a stale flag is corrected when the dialog is opened.

RLS: unchanged.

### API

Every route is project level `connection:create`, with 403 before any id lookup and 404 for another org or project. Every route has a `routeAccess` entry.

| Method | Path | Who may call it | Request | Response | Contract |
| ------ | ---- | --------------- | ------- | -------- | -------- |
| POST | `/api/projects/:projectId/webhooks` | `connection:create` (project) | `CreateWebhookRequest { connectionId }` | 201 `WebhookConfigurationDto` | `routes.projectConnections.webhookCreate` |
| DELETE | `/api/projects/:projectId/webhooks/:webhookId` | `connection:create` (project) | none | 204 | `routes.projectConnections.webhookRemove` |
| GET | `/api/projects/:projectId/connections/:connectionId/webhook-configuration` (existing) | `connection:create` (project) | none | `WebhookConfigurationDto` with `managed` | existing |
| PUT | `/api/projects/:projectId/connections/:connectionId/webhook-configuration` (existing) | `connection:create` (project) | existing | 409 for a managed provider | existing |
| POST | `/api/projects/:projectId/connections` and PUT `.../credential` (existing) | `connection:create` (project) | connect form with the new `apiSecret` field | existing; refusal answers 400 | existing |
| DELETE | `/api/projects/:projectId/connections/:connectionId` (existing) | `connection:create` (project) | none | existing | existing |
| GET | `/api/providers` (existing) | existing | none | new data fields in `ProviderDto` | existing |

Details:

- Follows backend.md §12 (two ids: the child is promoted to a project collection): `POST .../webhooks` creates the webhook on the project's board; one already there means no second one. It sets the flag, never switches the mode, and old-board webhooks do not block it (T6). Conflicts answer 409 for: board missing, secret missing, unreachable, provider reauth; also 503 and 429. A connection of another project or org answers 404.
- Follows: `DELETE .../webhooks/:webhookId`: the server finds the id among the webhooks of this project's own managed connections (each filtered by that connection's callback URL), else 404. Removing the current board's webhook clears the flag and sets the board to Polling through `ProjectsService.update`; removing an old-board one changes nothing else. A provider failure changes nothing. The secret is kept. `:webhookId` is shape-checked before any URL is built.
- Human (conflicts A and B): an already deleted webhook, whether not listed or Trello answering not found on the delete, answers 404. The web shows "This webhook was already deleted in Trello" (no error, no success toast), leaves the board mode unchanged and re-reads the status. The flag is re-read from Trello with no write.
- Agent call: the 404 notice is shown for any 404 on this call, since the dialog only offers ids it just read (architecture).
- `GET .../webhook-configuration`: for a managed provider it asks the provider live and reconciles the flag both ways; the mode is untouched. Agent call: finding it gone leaves the mode, because intake never reads the flag (ADR-0053) (architecture).
- `PUT .../webhook-configuration` answers 409 for a managed provider (it would mark ready with no webhook).
- Connect and credential: a `PluginError` with `setup_field_invalid` answers 400 with the pointer `/fields/<key>` and the field's `messages.invalid` (the mechanism `startRequest` uses); otherwise the existing 409 reauth or 503. The API logs provider, method, code and upstream status, never provider text.
- Disconnect, for a managed provider: webhooks are removed best effort after the runs-in-progress check passes and before secrets are deleted; a failure is logged by id and the disconnect stands (the credential is read before the row is deleted).
- Agent call: changing a managed board clears the flag and sets the board to Polling in the same update; `BoardDto.webhookReason` is `not_configured` for other boards (architecture). Clearing the board also clears the flag.
- T7: in `ConnectionsService.save` (reconnect and re-connect of the same account), after the new values are accepted and before `saveCredential`: if key or token differ, all this connection's webhooks are removed with the old credential (best effort), the flag is cleared and the board is set to Polling. Same key and token (new secret): kept.
- `GET /api/providers`: `toProviderDto` is given the origin of `PUBLIC_ORIGIN`.
- The webhook intake route is unchanged: a per-connection secret, with the constant-time compare in the plugin.

Contract changes (`packages/contracts`). Agent call: one field set for the manifest messages, used by the contracts, the SDK manifest and the web (architecture and ui-ux named them differently; one set, reason: the web reads exactly what the DTO carries):

- `schemas/providers.ts`: `ConnectFieldDto.help?`; `ConnectFieldDto.link? {label, url}` (https; the url may hold `{fieldKey}` of a text field, which the web URL-encodes); `ConnectFieldDto.messages.invalid` (existing); form method `origin? {label, value, help}` (`value` filled by the server); form method `messages.refused? {title, body}` (shown when Trello refuses and no field can be named).
- `schemas/connections.ts`: `WebhookSetupDto.managed? {listensFor, messages?}` where `messages` is optional text per reason code (`webhook_board_missing`, `webhook_secret_missing`, `webhook_unreachable`, provider reauth), shown instead of the generic web text; `WebhookConfigurationDto.managed` (nullable) `{board {path, name} | null, listensFor, webhooks [{id, board {path, name}, current}], secretSet}`; `CreateWebhookRequest {connectionId}`; reason codes `webhook_board_missing`, `webhook_secret_missing`, `webhook_unreachable`. `managed` absent means the manual flow, so GitHub's response is unchanged.
- `routes.ts` and `route-access.ts`: `projectConnections.webhookCreate` and `webhookRemove`, both `project('connection:create')`.

Naming: every path follows `docs/conventions/backend.md` §12 (the existing `webhook-configuration` and `connections` paths stay as they are).

Plugin SDK 2.3.0 and the Trello plugin:

- Plugin SDK: `ProviderRuntime.webhookAdmin?` (implemented in `webhook.ts`) with `list(ctx, {url}) -> [{id, path}]`, `create(ctx, {url, path})`, `remove(ctx, {id})`; manifest `webhookSetup.managed {listensFor, messages?}`; `ConnectField` `help` and `link`; form method `origin {label, help}` and `messages.refused {title, body}`; `PluginErrorReason` `webhook_unreachable`; `setup_field_invalid` also for form methods. Agent call: a new part rather than the deprecated `registerWebhookTarget`, which has no list or remove (architecture).
- Trello connect fields (all their help, link, origin, refusal and tip texts are plugin manifest data): `apiKey` (text), `token` (secret), `apiSecret` (secret, new). `completeConnect` returns `webhookSecret = apiSecret` (stored by the existing `save()` path) and credential `{apiKey, token}`.
- Which value was refused: a token equal to `apiSecret` gives field `token` with no call; `/members/me` 401 triggers a key-only probe `GET /members/trello?fields=id&key=`: 2xx gives field `token`, 401 gives field `apiKey`, anything else gives the generic reauth. Agent call: that probe (architecture). It is NOT verified against live Trello (it relies on key-only reads of public member data); the plan must record it as unverified.
- T9: any non-empty secret is accepted, so the SDK `CompletedConnectionSchema.webhookSecret` relaxes from `min(16)` to `min(1)` (`values.ts`).
- A wrong secret cannot be checked with Trello (no endpoint); deliveries answer 401 and the fix is Reconnect.
- Create: Trello `POST /webhooks` answering 400 maps to `webhook_unreachable`. `TrelloClient.request` gains DELETE. List, create and remove live in `webhook.ts`, which stays in the "webhooks" coverage group.
- `fake-board` gets the same managed abilities (see Testing).
- A stored credential without `apiKey` reads as needs reconnect (`client.authFor`).

### Folder structure

```text
packages/plugin-sdk/src/
├── manifest.ts            # M  field help and link, origin help, managed webhook
├── plugins.ts             # M  webhookAdmin on ProviderRuntime
├── errors.ts              # M  webhook_unreachable
├── values.ts              # M  shorter webhook secret allowed (min(1))
├── version.ts             # M  2.3.0
└── testkit/checks.ts      # M  contract checks for the new members

plugins/trello/
├── src/
│   ├── manifest.ts        # M  third field, texts
│   ├── connect.ts         # M  refused-field logic
│   ├── client.ts          # M  DELETE
│   ├── config.ts          # M  env vars removed
│   ├── index.ts           # M  wiring
│   └── webhook.ts         # M  verify with the connection secret; list, create, remove
└── test/
    ├── connect.test.ts    # M  new cases
    ├── webhook.test.ts    # M  new cases
    ├── contract.test.ts   # M  new cases
    └── fixtures/
        ├── webhooks.list.json     # A  fake recorded response
        └── webhook.created.json   # A  fake recorded response

plugins/fake/
├── src/
│   ├── manifest.ts        # M  secret field
│   ├── fake-board.ts      # M  managed webhook and refusal values
│   ├── connect.ts         # M  secret field
│   ├── store.ts           # M  managed webhook state
│   └── dev.ts             # M  dev control
└── test/
    ├── fake-board.test.ts # M  new cases
    ├── connect.test.ts    # M  new cases
    └── contract.test.ts   # M  new cases

packages/contracts/src/
├── routes.ts              # M  POST /api/projects/:projectId/webhooks, DELETE /api/projects/:projectId/webhooks/:webhookId (and its test)
├── route-access.ts        # M  two routeAccess entries (and its test)
└── schemas/
    ├── providers.ts       # M  new fields (and its test)
    └── connections.ts     # M  new fields, request, reason codes (and its test)

packages/core/
├── src/providers/
│   ├── host.ts            # M  managed flag, webhookAdmin binding
│   └── to-dto.ts          # M  origin
└── test/providers/registry.test.ts   # M  manifest changes, if affected

apps/api/
├── src/
│   ├── connections/
│   │   ├── connections.service.ts       # M  refusal mapping, disconnect and reconnect cleanup
│   │   ├── connections.controller.ts    # M  routes
│   │   ├── providers.controller.ts      # M  routes/provider data
│   │   └── managed-webhooks.service.ts  # A  status, create, remove
│   ├── app.module.ts                    # M  register the service, if connections are wired there
│   ├── projects/projects.service.ts     # M  board change or clear resets flag and mode; per-board readiness
│   └── dev/fake.controller.ts           # M  delete or fail a fake webhook
└── test/
    ├── connections.int.test.ts           # M  behaviour and access cases
    ├── providers.int.test.ts             # M  behaviour and access cases
    ├── webhook-configuration.int.test.ts # M  behaviour and access cases
    ├── webhooks.int.test.ts              # M  behaviour and access cases
    └── projects.int.test.ts              # M  behaviour and access cases

apps/web/
├── src/
│   ├── provider-agnostic.test.ts         # A  guard test: no provider name in the connection and webhook UI source
│   ├── components/
│   │   ├── ConnectDialog.tsx             # M  origin, help, link, refusal banner, reconnect note (styles, stories and tests too)
│   │   ├── DisconnectDialog.tsx          # M  webhook note (styles, stories and tests too)
│   │   ├── WebhookConfigDialog.tsx       # M  one dialog, two bodies chosen by data (config.managed absent = manual secret form, present = create and remove list); includes the "already deleted" notice; neutral doc comment
│   │   ├── WebhookConfigDialog.module.css    # M
│   │   ├── WebhookConfigDialog.stories.tsx   # M  managed stories added, GitHub stories untouched
│   │   └── WebhookConfigDialog.test.tsx      # M  managed cases added, existing cases unchanged
│   ├── ds/Overlay.module.css             # M  scrolling dialog body
│   ├── features/connections/
│   │   ├── queries.ts                    # M  wiring
│   │   ├── mutations.ts                  # M  wiring
│   │   └── connect.form.ts               # M  wiring
│   ├── screens/
│   │   ├── ProjectConnections.tsx        # M  wiring
│   │   └── connections.stories.tsx       # M  wiring
│   └── mocks/
│       ├── dto/providers.ts              # M  fixtures (provider texts are data here)
│       └── msw/connections.ts            # M  scenarios
└── e2e/
    ├── mock/
    │   ├── connect-provider-help.spec.ts # A
    │   ├── managed-webhook.spec.ts       # A  drives the one Configure webhook dialog
    │   ├── connect-methods.spec.ts       # M  changed fields
    │   └── project-connections.spec.ts   # M  changed fields
    └── local/                            # no new or changed local spec is run (human decision, see Testing)
        ├── connections.spec.ts           # M  changed fields (kept compiling only; not run)
        └── helpers.ts                    # M  changed fields (kept compiling only; not run)

docs/
├── adr/
│   ├── 0054-managed-provider-webhooks.md # A  decision record, with section "Web stays provider-agnostic"
│   ├── 0045.md                           # M  amendment "web stays provider-agnostic"
│   ├── 0050.md, 0051.md, 0053.md         # M  amendment notes
│   └── README.md                         # M  index
├── conventions/
│   ├── architecture.md                   # M  §3: apps/web holds no provider name, flow or wording; a provider difference reaches web only as plain data in ProviderDto (MUST / MUST NOT)
│   ├── frontend.md                       # M  provider/data section: one generic dialog per concern, driven by DTO data; a provider-specific component or `if provider === ...` is a review blocker; stories and mock fixtures may use provider names as data only
│   └── code-review-checklist.md          # M  one line for the isolation rule
└── runbooks/
    ├── connect-trello.md                 # M  no deployment key
    └── platform-setup.md                 # M  no deployment key
.env.example                              # M  no deployment key
```

### Third-party libraries

None new. No new dependency.

### Services and integrations

| Service | New or existing | How it is used |
| ------- | --------------- | -------------- |
| Trello REST | existing (list, delete webhook and the key probe are new calls) | Check key and token, list, create and delete webhooks; 429 handled |
| SecretStore | existing | Holds key and token in the connection Secret and the API secret in the connection webhook Secret |
| Postgres | existing | Connection rows and the `webhook_configured_at` flag, through `withOrg` |
| Temporal schedules | existing | Updated through `ProjectsService` when the mode changes |

### Configuration

| Name | Kind | Added or changed | Where it is set | Default | Used by | Purpose |
| ---- | ---- | ---------------- | --------------- | ------- | ------- | ------- |
| `TRELLO_API_KEY` | env var | removed | `config.ts`, `.env.example`, runbooks | none | `apps/api` | Deployment-wide key, replaced by a key per project |
| `TRELLO_API_SECRET` | env var | removed | `config.ts`, `.env.example`, runbooks | none | `apps/api` | Deployment-wide secret, replaced by a secret per connection |

Trello `deploymentReady` is removed. The allowed origin is the origin of `PUBLIC_ORIGIN`, supplied by the server.

### Other decisions

- Secrets: key and token in the connection Secret, API secret in the connection webhook Secret; never returned or logged; deleted on disconnect (security.md §1). `secretShapes` already covers 64 hex. The Create token link carries only the API key (public).
- Events: no change.
- Failure and scale: opening the dialog makes a few Trello calls; 429 is handled. Project deletion does not remove webhooks (T8).
- Sensitive paths: webhooks, secrets/tokens, RLS/`withOrg`. The PR gets `review:sensitive`.
- ADR 0054: records the exception to ADR-0050 and ADR-0053, amends ADR-0051 (env vars removed) and ADR-0053 BR-1 (the Trello connect form takes the API secret), and carries the section "Web stays provider-agnostic".
- ADR-0045 gets an amendment note pointing to it (`web -> contracts only`; the manifest and SDK data model is how web learns provider differences).
- Isolation rule, written into ADR-0054, ADR-0045, `architecture.md` §3 and `frontend.md`: `apps/web` holds no provider id, name, flow or wording; all provider words (field help, link label and url, refusal messages, origin help, webhook tip) come from the plugin manifest as plain strings and web interpolates only the `displayName` already in `ProviderDto`. A provider-specific component, a `provider === '...'` test or a provider name literal in `apps/web/src` outside `mocks/`, stories and tests is a review blocker. Agent call: no new lint rule or dependency; the rule is enforced by the convention text, the checklist line and the guard test (architecture: the human asked that this mistake not recur).

## UI and Storybook

Isolation rule for this whole section (human decision at Gate A; ADR-0045 amendment, ADR-0054, `architecture.md` §3, `frontend.md`): web branches on data (`config.managed`, `field.help`, `field.link`, `method.origin`, `method.messages`), never on a provider id or name. Web copy is generic: it may say the provider's `displayName` (data) and the concepts connection, board and webhook. A sentence that only makes sense for one provider (where to find a key, what a Secret is, what to click) lives in the plugin manifest and arrives as a string. Agent call: a guard test (see Testing) fails when the connection and webhook UI source names a provider (ui-ux: convention text alone did not stop this mistake).

Screens and components this changes:

- `/o/$org/p/$project/desk/connections` (no new route): ConnectDialog (connect, reconnect), the existing WebhookConfigDialog (row ... menu > Configure webhook; the route is unchanged and passes the same props plus the create and remove mutations), DisconnectDialog. On `desk/agent?tab=github`, only the Clear-board confirmation note changes; the picker and mode switch are unchanged.
- WebhookConfigDialog (changed, one dialog for every provider): it branches on `config.managed`. Absent: today's manual body (secret field, Generate, steps, last event), unchanged for GitHub. Present: the managed body, drawn from `config.managed`: Board, Listens for (`managed.listensFor`, a plugin string), Status, one row per webhook, Create and Remove actions, confirm, notices. Props gain `onCreate`, `onRemove(webhookId)`, `creating`, `removing` and `createError` / `removeError` reason codes. The secret form shows only when `managed` is absent; `config.steps` and `config.values` keep rendering. Footer: managed shows Cancel and Create webhook (not created) or Close (active); manual keeps Cancel and Save. While `config` loads, the body is a skeleton for both, with a generic title and lead, so nothing flashes. Agent call: the route reads `ProviderDto.webhookSetup.managed` only to choose which mutations to wire, never the provider id (ui-ux).
- ConnectDialog (changed): `method.origin` block with `CopyValue`; per-field `help`; per-field `link` (static, or built from a text field's value, URL-encoded, https only, new tab, `noopener noreferrer`); refusal banner from the method's manifest messages; generic reconnect note. All from the manifest.
- DisconnectDialog (changed): generic managed-webhook note variants (disconnect, clear), shown when `webhookSetup.managed` is set. A managed provider needs no webhook-mode check, so no checking or failed state.
- ds Dialog (changed): body scrolls, footer fixed when taller than the viewport.
- Reused: Banner, Button, Field, TextInput, Skeleton, InlineStatus, AppLink, CopyValue. No new token; tokens only.
- States, ConnectDialog: reconnect with note; default; link absent (with hint) until its source field is typed; saving; field errors (empty, refused field); banners for refused with no field, unreachable, generic. Rows: existing needs_reconnect for connections with no own key.
- States, WebhookConfigDialog (managed only): checking (skeleton); status read failed (banner and Try again, no actions); not created; creating; active; confirm remove; removing; remove failed; already deleted notice; no board (empty); create failed (board missing, secret missing, refused, unreachable, no answer); leftover old-board rows. Manual states unchanged. Permission denied: no menu item.
- Agent call: a webhook whose board has no readable name shows the board id (ui-ux).

User flows:

- Connect: Connect > the form shows the origin with Copy (when the server supplies it) > fields in manifest order, each with its help and optional link > Connect > toast "Connected {displayName}." No webhook. Example from the Trello plugin's manifest data: copy Allowed origin > open the Trello app page > paste API key and API secret > Create token on Trello > Allow > paste token.
- Failure: the server points at a field (`/fields/<key>`): the field shows the manifest's `messages.invalid`. Refused with no field: banner from the method's `messages.refused`, else the generic "{displayName} refused the details. Check them and try again." Unreachable: generic banner. Other: the existing banner with the request id. Agent call: token and secret are cleared on failure and text fields are kept, as the existing ConnectDialog does (ui-ux). The secret cannot be checked at connect.
- Reconnect: the same dialog with all required values again (secrets are never read back). When `webhookSetup.managed` is set and a webhook is configured, the generic note shows before submit. A new key or token removes the webhook and sets Polling (T7, BR-33); changing only the secret keeps it.
- Webhook (managed body): Configure webhook > checking > Not created > Create > Active (dialog stays open) > Remove from {displayName} > confirm in place > Not created, board Polling. A manual provider (GitHub) keeps its secret flow.
- Old-board webhook (T6): rows of `managed.webhooks` with `current: false`, each with its own Remove, also next to Active; Create stays enabled; the current row's confirmation says the board goes back to Polling, an old-board row's does not and the current board's mode is kept.
- Already deleted (T10 and conflicts A and B): Remove answers 404; the view leaves the confirm view, shows an info notice, re-reads the status and refreshes the trigger view; no success toast; mode untouched. Same for an old-board webhook.
- Disconnect: existing flow with a generic note. Clear board: a generic note that the webhook stays and is removed from Configure webhook.
- Data on screen: the status query (`useWebhookConfiguration`) runs only while the dialog is open (`staleTime` 0, `gcTime` 0). Create and remove are not optimistic; they invalidate status, the connections list, the project connection and the trigger view. The dialog cannot be closed while writing. No SSE.
- Forms: `connect.form.ts` required check from the manifest `required`, server field pointers for refusal. Secret fields (manifest `secret`) are `type=password`, start empty and are never cached.
- Role-based UI: `connection:create` (project) for connect, the menu item and the dialogs; member and viewer cannot open Connections (ADR-0052). Hiding is not authorization; the API decides.
- Accessibility: dialog focus trap and return to the ... button; help via `aria-describedby`; errors `role=alert`; links say they open a new tab; status is text; on the confirm view focus Cancel, and after create or remove focus the primary footer button; each row's Remove has the board in its accessible name.
- Layout: dialog max-height with a scrolling body (`Overlay.module.css` has none today); URL and board names wrap on a phone.

Copy, generic (written in web; `{p}` is the provider `displayName`; Agent calls from ui-ux):

- Dialog title "Configure webhook" for every provider (not a provider-named title). Labels "Board", "Webhook URL", "Listens for", "Status"; status "Not created" or "Active on {p}". Buttons "Cancel", "Create webhook" or "Creating…", "Remove from {p}" or "Removing…", "Close".
- Checking "Checking {p}…"; check failed "Could not check the webhook at {p}." with "Try again".
- No board "Pick a board on Repository and board first." (link).
- Create failed: refused "{p} refused the connection's credentials. Reconnect this connection."; secret missing "The signing secret is not set. Reconnect this connection and enter it."; unreachable "{p} could not reach Agent Desk. It needs a public address."; no answer "{p} did not answer. Try again." A plugin's `webhookSetup.managed.messages` replaces the generic text for its reason code.
- Confirm "Remove the webhook from {p}? The board goes back to Polling." with "Cancel" and "Remove" (old board: "Remove the webhook on {board} from {p}?"). Remove failed "Could not remove the webhook. Nothing was changed. Try again."
- Leftover "A webhook is still on {board}." with button "Remove" (accessible name "Remove the webhook on {board}"). Toasts "Webhook created.", "Webhook removed. The board is on Polling." and "Webhook removed."
- Already deleted "This webhook was already deleted at {p}."
- Reconnect note "New credentials remove the webhook and set the board to Polling. Create it again with Configure webhook. If the old credentials no longer work, delete the old webhook at {p}."
- Disconnect note "Agent Desk also removes its webhook from {p}. If {p} cannot be reached, delete it there."
- Clear note "The webhook stays at {p}. Remove it with Configure webhook on Connections."
- Connect: "Connected {p}."; refused with no manifest text "{p} refused the details. Check them and try again."; unreachable "{p} did not answer. Try again in a moment." Secret fields keep "Stored encrypted. It is never shown again."

Copy from the Trello plugin manifest (plugin data in `plugins/trello`, never written in web; the mock provider fixture only repeats it as data):

- Origin: label "Allowed origin", help "Trello asks for it when you create the app. Add it to the app's allowed origins."; field order API key, API secret, API token.
- API key help "In your Trello app, open Trello Auth and copy the API key." link "Open Trello's app page" (https://trello.com/apps/admin).
- API secret help "The Secret on the same page. Agent Desk uses it to check Trello's deliveries."
- API token help "Not the Secret. Create it for the API key above, select Allow, and paste it here." link "Create token on Trello" (opens Trello's approval page for the typed key, read and write, no expiry); before a key is typed: "Enter the API key to get the link."
- Field `messages.invalid`: key "Trello refused this API key."; token "Trello refused this token. Create it with Create token on Trello; the Secret is not the token."
- Method `messages.refused`: title "Trello refused the key or token", body "Check both values. The Secret is not the token."
- `webhookSetup.managed.listensFor` "card comments"; `webhookTip` "Webhooks need a public address Trello can reach. Create one with Configure webhook on Connections." The API steps are removed.
- Existing trigger tip copy is unchanged.

Prototype: skipped by the human at planning time

**Blocker: Storybook first.** Before any task that implements this UI in `apps/web/src/{app,features}` or wires it to data starts, the related Storybook stories are added or updated and reviewed: every changed or new `ds/`, `components/` and `screens/` piece has a story for each state above (default, loading, empty, error, and the others the spec names), fed from `@/mocks` fixtures. No UI implementation work begins until that is done.

Stories named by the ui-ux area: WebhookConfigDialog (existing GitHub stories untouched; managed stories added: checking, not created, creating, active, confirm remove, old-board row, check failed, no board, create failed, fed with generic provider data such as a display name "Example Board Provider", which proves the dialog needs no provider knowledge; Agent call, ui-ux), ConnectDialog (origin, help, link, key typed, refused, unreachable, reconnect note, saving), DisconnectDialog (managed disconnect, clear), Dialog (tall), `screens/connections.stories.tsx`. Fixtures: `mocks/dto/providers.ts` and `mocks/msw/connections.ts` scenarios; provider texts are data there.

## Testing

Confirmed by the human at planning time.

Layers (lowest that proves it): `plugins/trello/test` with `recordedTransport` for the refusal probe, webhook list/create/delete mapping, the 400 mapping, signature, manifest help/link, no own key and polling; `apps/api/test/*.int.test.ts` for connect and credential, refusal pointers and log, webhook routes, reconnect order, mode rules, board change, disconnect, project delete, access and intake signature; `packages/contracts`, `packages/plugin-sdk` testkit and `plugins/fake/test`; `apps/web` component and stories; `apps/web/src/provider-agnostic.test.ts` for the isolation rule.

| Rule | Behaviour | Layer | Where the test lives | E2E env |
| ---- | --------- | ----- | -------------------- | ------- |
| BR-1 | Allowed origin with Copy (text from manifest data) | e2e | `e2e/mock/managed-webhook.spec.ts` | mock |
| BR-2 | Per-field help, token help says the Secret is not the token | e2e | `e2e/mock/connect-provider-help.spec.ts` | mock |
| BR-3 | Valid values: Working, boards pickable, no webhook | e2e | `e2e/mock/managed-webhook.spec.ts` ("no webhook created" also in `apps/api/test/connections.int.test.ts`) | mock |
| BR-4 | Refused value named (key, token, or "key or token") | e2e | `e2e/mock/managed-webhook.spec.ts` (also `plugins/trello/test/connect.test.ts`, `apps/api/test/providers.int.test.ts`) | mock |
| BR-5 | Empty value gives a field error | e2e | `e2e/mock/connect-provider-help.spec.ts` | mock |
| BR-6 | Secret masked, required, never shown again | e2e | `e2e/mock/managed-webhook.spec.ts` | mock |
| BR-8 | Not-created dialog content | e2e | `e2e/mock/managed-webhook.spec.ts` | mock |
| BR-9 | Active read-only dialog, no second hook | e2e | `e2e/mock/managed-webhook.spec.ts` | mock |
| BR-10 | Create keeps the mode, Webhook selectable | e2e | `e2e/mock/managed-webhook.spec.ts` | mock |
| BR-11 | Webhook not selectable before create (the API refuses) | integration | `apps/api/test/*.int.test.ts` | — |
| BR-12 | Remove with confirm and cancel | e2e | `e2e/mock/managed-webhook.spec.ts` | mock |
| BR-13 | Deleted in Trello shows Not created and the warning | e2e | `e2e/mock/managed-webhook.spec.ts` | mock |
| BR-14 | Disconnect removes the webhook | integration | `apps/api/test/*.int.test.ts` with `fake-board`; `plugins/trello/test/webhook.test.ts` | — |
| BR-15 | Old-board webhook with its own Remove | e2e | `e2e/mock/managed-webhook.spec.ts` | mock |
| BR-16 | No board: cannot create | e2e | `e2e/mock/managed-webhook.spec.ts` | mock |
| BR-17 | Create refused key or token | e2e | `e2e/mock/managed-webhook.spec.ts` | mock |
| BR-18 | Secret not set message | integration | `apps/api/test/*.int.test.ts`, `apps/web` component test | — |
| BR-19 | Trello cannot reach the server | e2e | `e2e/mock/managed-webhook.spec.ts` | mock |
| BR-20 | No `connection:create`: no menu, 403 | e2e | `e2e/mock/managed-webhook.spec.ts` (also API int) | mock |
| BR-21 | Other org or project: 404 | integration | `apps/api/test/*.int.test.ts` | — |
| BR-22 | Signed delivery starts a run, wrong signature none | integration | `apps/api/test/webhooks.int.test.ts` (real Trello plugin on intake); `plugins/trello/test/webhook.test.ts` | — |
| BR-23 | No own key: Needs reconnect | e2e | `apps/web/e2e/mock/` Trello cases in the connection specs | mock |
| BR-25 | Polling board starts a run with no webhook | integration | `apps/api/test/webhooks.int.test.ts` | — |
| BR-26 | Trello does not answer on Connect | e2e | `e2e/mock/managed-webhook.spec.ts` | mock |
| BR-27 | Create token link for the typed key | e2e | `e2e/mock/connect-provider-help.spec.ts` | mock |
| BR-29 | Remove fails: error, nothing changed | e2e | `e2e/mock/managed-webhook.spec.ts` | mock |
| BR-30 | Status check fails: Try again | e2e | `e2e/mock/connect-provider-help.spec.ts` | mock |
| BR-31 | Disconnect with Trello unreachable | integration | `apps/api/test/connections.int.test.ts` with `fake-board` | — |
| BR-32 | Board change on a Webhook board gives Polling | integration | `apps/api/test/projects.int.test.ts` | — |
| BR-33 | Reconnect with new key or new token removes the webhook | integration | `apps/api/test/connections.int.test.ts` with `fake-board` (new key and new token cases) | — |
| BR-34 | Same key and token keeps webhook and mode | integration | `apps/api/test/connections.int.test.ts` with `fake-board` | — |
| BR-35 | Remove on an already deleted webhook | e2e | `e2e/mock/managed-webhook.spec.ts` | mock |
| BR-36 | Reconnect warning while a webhook exists | e2e | `e2e/mock/connect-provider-help.spec.ts` | mock |
| BR-37 | Clear-board note | e2e | `e2e/mock/connect-provider-help.spec.ts` | mock |
| BR-38 | Disconnect confirmation note | e2e | `e2e/mock/connect-provider-help.spec.ts` (also DisconnectDialog test and story) | mock |
| — | T8: project delete makes no provider removal call; later delivery to the old URL is refused | integration | `apps/api/test/*.int.test.ts` | — |
| — | T9: short secret connects; empty or spaces-only refused (through the real save path) | integration | `apps/api/test/*.int.test.ts` | — |
| — | T7 order: new values checked, removal with the old token, then save; refused or different account removes nothing; removal failure still reconnects with Polling | integration | `apps/api/test/*.int.test.ts` | — |
| — | Create twice gives one; disconnect refused by runs removes nothing; other project's webhook never shown or removed; PUT is 409 for a managed provider | integration | `apps/api/test/*.int.test.ts` | — |
| — | Refusal probe cases (token equals secret: no call; me 401 + probe 2xx = token; probe 401 = key; other = unknown; no answer = unavailable; probe carries the key only) | unit | `plugins/trello/test/connect.test.ts` | — |
| — | Isolation rule: the connection and webhook UI source names no provider (the check fails on a string with a provider name and passes on one without) | unit | `apps/web/src/provider-agnostic.test.ts` | — |
| — | One dialog, two bodies: a manual DTO (no `managed`) renders exactly as today for GitHub; a managed DTO with a made-up provider name renders from data; ConnectDialog and DisconnectDialog render help, link, origin and notes of a made-up provider ("Acme Board") | component/story | `apps/web/src/components/WebhookConfigDialog.test.tsx`, `ConnectDialog.test.tsx`, `DisconnectDialog.test.tsx` | — |
| — | The manual GitHub dialog still opens with secret field, Generate and Save (no flash or switch to managed content) | e2e | the existing mock specs for the manual dialog, plus one new regression case in `e2e/mock/managed-webhook.spec.ts` | mock |
| — | Provider texts live in the plugin manifest (help, link, origin, refusal messages, managed messages, notes, tip) | contract | `plugins/trello/test/contract.test.ts`; `packages/plugin-sdk` testkit; `packages/contracts` DTO tests | — |
| — | Tall dialog scrolls with the footer reachable | e2e | `e2e/mock/connect-provider-help.spec.ts` (phone viewport) | mock |

Bug fixes that fail today (test first): `plugins/trello/test/connect.test.ts` (refused token reported on the token field), `apps/api/test/providers.int.test.ts` (refusal answer points at the value; log has `upstreamStatus`), `apps/web/src/components/ConnectDialog.test.tsx` (help and reason shown).

**Human decision at Gate A: mock e2e only, no local e2e.** Only mock/stub e2e specs are written. No `e2e/local` spec is written or run for this change, and the developer must skip local e2e verification. The plan must say so, and must not list a local e2e run among its steps or its done checks. Rules that were local-only (BR-14, BR-31, webhook create and remove against `fake-board`, the signature) are proved at the lowest layer instead (see "Not provable by e2e").

Mock e2e is enough for BR-36, BR-37 and BR-38 (Agent call: the text is a manifest-driven note only the web app shows) (testing). The removal itself (BR-14, BR-31) is proved in API integration.

Existing component cases of `WebhookConfigDialog.test.tsx` (read-only values and copy, Save sends the secret, skeleton, load error, saving, save error, saved secret never shown, last event, Generate, Copy secret, no-secret provider steps, Cancel and Escape, secret cleared on close) stay green and unchanged; new cases are only added. Component cases for the managed body assert the text the fixture supplies, not literals in web: checking, check failed with Try again (BR-30), not created and Create (BR-8), Active read-only with Remove and Close (BR-9), confirm with Cancel focused, old-board row with its own Remove while Create stays on (BR-15), already deleted (BR-35), no board (BR-16), create refused, secret missing, unreachable (BR-17 to BR-19), per-row busy and disabled rules.

Guard test (Agent call: a vitest unit test with no new dependency, using existing file reads; reason: rule 3 was only convention and `scripts/check-plugin-boundaries.ts` covers only plugins and the SDK; testing): `apps/web/src/provider-agnostic.test.ts` reads the non-test, non-story, non-mock source (`.tsx`, `.ts`, `.module.css`) of the connection and webhook UI (`components/{WebhookConfigDialog,ConnectDialog,DisconnectDialog,CopyValue}`, `features/connections/**`, the route `o.$org.p.$project.desk.connections.tsx`) and fails on a case-insensitive word match of known provider names (one constant, extended when a plugin is added), comments included; the existing doc comment naming GitHub in `WebhookConfigDialog.tsx` is reworded to a neutral example in the same change. Its scope is only those files, because sign-in, profile, `providerLogos`, icons and the SCM picker name providers today for logos and auth; widening it is a later change, and the plan states this limit. The provider names listed are `trello`, `github`, `gitlab`, `jira`, `linear`, `slack` and `bitbucket` (Agent call: the union of the two lists the testing and ui-ux areas gave).

Spec files: `e2e/mock/connect-provider-help.spec.ts` and `e2e/mock/managed-webhook.spec.ts` (MSW scenarios in `apps/web/src/mocks/msw/connections.ts`; the name is kept so the rule table needs no change, and the specs drive the one Configure webhook dialog with a provider fixture). `fake-board` plays Trello in plugin and API integration tests, and `fake` keeps the manual dialog (Agent call: testing).

### Not provable by e2e

- Human decision (Gate A): mock e2e only, so no behaviour is proved by a local e2e. BR-11, BR-14, BR-21, BR-22, BR-25, BR-31, BR-32, BR-33 and BR-34 (webhook creation and removal at the provider, signature, run start, mode changes, tenant 404) are proved in API and plugin integration tests with `fake-board`, as the table shows. Reason: human chose mock e2e only. The mock specs prove only what the web app shows, with scripted MSW answers.
- BR-18: a connection without a secret cannot be made through the app; proved by API integration and component tests.
- T7 order, T8, T9, the probe cases and the other rows with `—` in E2E env: proved at the lowest layer shown in the table.
- Live Trello (signature, calls, refusals, the key-only probe, the token link): no live account is used. The plan records the probe as unverified.

### Fakes and fixtures

- New: `fake-board` managed webhook list/create/remove; hooks tied to the creating token (list and remove only with it, as Trello does), which proves the T7 order; a required secret field; values for key refused, token refused, unknown and no answer (keep `refuse`); a dev control to delete a hook; scripted create, remove and list failures.
- Changed because of the new required field: `connectFakeBoard` (`e2e/local/helpers.ts`, edited so it still compiles; the spec is not run), `BOARD_FIELDS` (`providers.int.test.ts`), `fillBoardForm` (`connections.spec.ts`). The "API secret" label keeps the `/webhook secret/i` assertion valid.
- New fixtures in `plugins/trello/test/fixtures`: webhook list, created, 401 key, 401 token, public member (probe), callback unreachable.
- `apps/web/src/mocks`: provider fixtures (manifest data and states); provider texts are data there.
- Agent call: no test-only base URL for Trello (testing).

### Security tests

- Webhook POST and DELETE (including an old-board webhook), another project's `connectionId` or `webhookId` (404, still there) and GET webhook-configuration: project admin allowed; member and viewer 403, including a made-up id; admin of P1 gets 404 on P2; org B gets 404; no provider call on denial. No own scope.
- A removal request can only name a webhook of this connection's callback URL.
- Delivery missing, wrong, from another project, or with no secret answers 401 and writes nothing; the real Trello plugin on the intake route; `POST /webhooks/trello` is refused.
- Key, token and secret never appear in DTOs, audit, logs or problems; short secrets are asserted absent directly because `redact.ts` has `MIN_SECRET_LENGTH` 6.
- The typed key in the token link is encoded, the host is fixed, and the link has `noopener noreferrer`. Trello text never surfaces. Ids are checked before they become URL segments.
- Isolation: the guard test above is the check that web holds no provider name; the plugin manifest tests prove the texts moved out of web.
- All of it goes through the real guard and `withOrg`; no mocked access check. At least one role-based e2e case: a lower role cannot do or see it (BR-20).

### Coverage risks

- One dialog with two bodies: every new branch needs a component case so changed web lines stay above 80%; the existing manual cases keep the manual branch covered.
- Gate groups: webhooks 90/75 (Trello `webhook.ts`, API intake), secrets-tokens 84/73 (Trello `connect.ts`), plugin-trello 80/70; the api, web and contracts baselines are tight. Webhook calls stay in `webhook.ts`, so they sit in the "webhooks" group. The unit and integration tests above cover them.
- Determinism: inject time; unique fake accounts; `expect.poll`; clipboard permission; a fixed viewport for the tall-dialog case. For T10 in mock e2e, the status query must not refetch between the scripted MSW delete and the Remove click (no reload or focus change between them).
- No workflow change; schedule updates are asserted in API integration with `FakeTemporalClient`. No migration.

## Agent calls

- Agent call: the board and mode stay on the existing board screens; the Connect dialog only connects (architecture: keeps the change small).
- Agent call: no schema change and no migration (architecture: the existing flag is reused).
- Human decision (Gate A rev 2, not an agent call): `apps/web` follows the isolation rule strictly; one existing `WebhookConfigDialog`, extended and driven by plugin data, instead of a new dialog; ADR-0054 and an ADR-0045 amendment plus convention docs record it so the mistake does not recur.
- Agent call: one field set for the manifest messages across contracts, SDK and web: field `help`, `link`, `messages.invalid`; method `origin {label, value, help}` and `messages.refused {title, body}`; `webhookSetup.managed {listensFor, messages?}`; `WebhookConfigurationDto.managed {board | null, listensFor, webhooks [{id, board, current}], secretSet}` (architecture and ui-ux named them differently; reason: web reads exactly what the DTO carries).
- Agent call: where a plugin wants its own wording for a webhook failure, `webhookSetup.managed.messages` per reason code replaces the generic web text (architecture: provider advice belongs to the plugin).
- Agent call: the route reads `ProviderDto.webhookSetup.managed` only to choose which mutations to wire, never a provider id (architecture and ui-ux).
- Agent call: one dialog title "Configure webhook" and generic copy with `{displayName}` (ui-ux).
- Agent call: a guard test and convention text, no new lint rule or dependency, enforce the isolation rule (testing, architecture, ui-ux).
- Agent call: the guard test's scope is the connection and webhook UI files only, and its name list is the union of both lists (testing).
- Agent call: managed stories use a generic fixture name to prove the dialog needs no provider knowledge (ui-ux).
- Agent call: the new webhook-admin part rather than the deprecated `registerWebhookTarget` (architecture: it has no list or remove).
- Agent call: the key-only probe to tell which value was refused (architecture; unverified live).
- Agent call: the 404 notice is shown for any 404 on the remove call (architecture: the dialog only offers ids it just read).
- Agent call: GET finding the webhook gone leaves the mode (architecture: intake never reads the flag).
- Agent call: changing or clearing a managed board clears the flag and sets Polling in the same update (architecture and business).
- Agent call: a webhook found deleted at Trello leaves the saved mode unchanged and shows the existing warning (business).
- Agent call: a Polling switch removes nothing; Remove deletes the webhook only (business).
- Agent call: a new API key is treated like a new token (business).
- Agent call: removal only after new values are accepted; a failed removal does not block reconnect (business).
- Agent call: allowed origin is the origin of `PUBLIC_ORIGIN` (business).
- Agent call: the Create token link appears only once a key is typed and carries the key only (business).
- Agent call: "project secrets" means the connection's own secret entry (business).
- Agent call: Remove failure shows an error and changes nothing (business).
- Agent call: Disconnect completes when Trello is unreachable, logged by id (business).
- Agent call: clearing the board counts as a board change (business).
- Agent call: a connection with no key of its own shows Needs reconnect; one with no secret keeps polling (business).
- Agent call: the bot-account recommendation goes in the runbook only (business).
- Agent call: secrets cleared on a failed connect, key kept (ui-ux: existing behaviour).
- Agent call: a webhook with no readable board name shows the board id (ui-ux).
- Agent call: all dialog copy above (ui-ux).
- Human decision (Gate A, not an agent call): mock e2e only; no local e2e is written or run, and the developer skips local e2e verification; the plan says so. Local-only rules move to integration (reason: human chose mock e2e only).
- Agent call: mock e2e is enough for BR-36 to BR-38 because the text is a manifest-driven note only the web app shows (testing).
- Agent call: `fake-board` plays Trello and `fake` keeps the manual dialog; no test-only base URL for Trello (testing).

## Open questions

- Architecture's `FILES` still lists `apps/web/e2e/local/managed-webhook.spec.ts` as added; the Gate A decision (mock e2e only) and the testing area say it is not written, so this spec does not list it. Owner: the architecture area, no human answer needed.
- Guard test scope: ui-ux names the whole `components`, `features/connections` and `screens` folders and the names `github`, `trello`, `jira`, `gitlab`, `bitbucket`; testing names specific files and a different name list. The spec uses testing's files and the union of the names, as an Agent call. Owner: the human, if the wider folder scan is wanted.
- The business area says BR-8 and BR-9 are "reworded below" but gives no new text; the spec keeps their wording, which already fits the one data-driven dialog. Owner: the business area.

## E2E requirements

These rules are requirements. Each is what a project admin can see at the UI (Connections page and its dialogs); the feature is done when every case below passes as an e2e spec. Derived from this spec's business rules and the sibling sources it cites (ADR-0036, ADR-0052, the webhook-config spec), not from the code. All cases run as mock e2e with scripted MSW answers; no local e2e is written or run (spec ## Testing, Gate A decision).

### Rules

| Id | Category | Rule | Source |
| -- | -------- | ---- | ------ |
| BR-1 | conditional-display | When an admin opens Connect or Reconnect for Trello, they see the allowed origin (scheme and host, no path) with a Copy button. | spec ## Business rules > Rules |
| BR-2 | conditional-display | When the dialog is open, API key, API token and API secret each say where to find it, and the token help says the Secret is not the token. | spec ## Business rules > Rules |
| BR-3 | feedback-state | When valid values are submitted, the connection is Working, its boards are pickable, and no webhook is created. | spec ## Business rules > Rules |
| BR-4 | feedback-state | When Trello refuses, nothing is saved and the dialog names the refused value (API key, or API token when the key alone is accepted); it says "key or token" when it cannot be told. | spec ## Business rules > Rules |
| BR-5 | validation | When key, token or secret is empty, the admin sees a field error and nothing is saved. | spec ## Business rules > Rules |
| BR-6 | persistence | The secret field is masked, required on Connect and Reconnect, and never shown again. | spec ## Business rules > Rules |
| BR-8 | conditional-display | When Configure webhook is opened and none exists, the dialog shows Board, Webhook URL with copy, "listens for card comments", Not created, Cancel and Create webhook. | spec ## Business rules > Rules |
| BR-9 | conditional-display | When one exists for the current board, the dialog shows Active on Trello, read-only, with Remove from Trello and Close; never a second one for that board. | spec ## Business rules > Rules |
| BR-10 | state-transition | When Create succeeds, the webhook is Active, the mode stays Polling, and Webhook becomes selectable. | spec ## Business rules > Rules |
| BR-11 | state-transition | When no webhook is created, Webhook cannot be selected (the API refuses). | spec ## Business rules > Rules |
| BR-12 | state-transition | When the admin clicks Remove, they must confirm; confirm deletes it at Trello, shows Not created and sets the board to Polling; cancel changes nothing. | spec ## Business rules > Rules |
| BR-13 | persistence | When a webhook was deleted in Trello, the next open shows Not created, and a Webhook board shows the Switch to polling warning. | spec ## Business rules > Rules |
| BR-14 | side-effect | When the connection is disconnected, its webhook is removed at Trello. | spec ## Business rules > Rules |
| BR-15 | conditional-display | When the board is changed or cleared and a webhook is left on the old board, the dialog shows it with its own Remove; Create stays available for a new board; removing the old one leaves the current webhook and mode alone. | spec ## Business rules > Rules |
| BR-16 | feedback-state | When no board is picked, the dialog says so and Create is not possible. | spec ## Business rules > Rules |
| BR-17 | feedback-state | When Trello refuses the key or token on create, the dialog says so. | spec ## Business rules > Rules |
| BR-18 | feedback-state | When the connection has no secret stored, the dialog says the signing secret is not set. | spec ## Business rules > Rules |
| BR-19 | feedback-state | When Trello cannot reach the server, the dialog says so. | spec ## Business rules > Rules |
| BR-20 | permission | Without `connection:create` there is no menu item, and view, create and remove answer 403. | spec ## Business rules > Rules |
| BR-21 | permission | For another org or project, the same calls answer 404. | spec ## Business rules > Rules |
| BR-22 | side-effect | On a Webhook board, a /command comment signed with the connection's secret starts a run; a wrong signature starts none. | spec ## Business rules > Rules |
| BR-23 | state-transition | A connection with no key of its own shows Needs reconnect. | spec ## Business rules > Rules |
| BR-25 | side-effect | On a Polling board, a /command comment starts a run with no webhook. | spec ## Business rules > Rules |
| BR-26 | feedback-state | When Trello does not answer on Connect, the dialog says so, not "refused". | spec ## Business rules > Rules |
| BR-27 | navigation | When an API key is typed, "Create token on Trello" opens Trello's approval page for that key, read and write, no expiry. | spec ## Business rules > Rules |
| BR-29 | feedback-state | When Remove fails, the admin sees an error, the webhook is still Active and the mode is unchanged. | spec ## Business rules > Rules |
| BR-30 | feedback-state | When the status check fails, the dialog shows a load error with Try again, never Not created. | spec ## Business rules > Rules |
| BR-31 | side-effect | When Trello is unreachable on Disconnect, the connection still disconnects. | spec ## Business rules > Rules |
| BR-32 | state-transition | When the board is changed on a Webhook board, it shows Polling. | spec ## Business rules > Rules |
| BR-33 | state-transition | When a reconnect succeeds with a new token or API key while a webhook exists, the webhook is removed, the board is Polling and the dialog shows Not created. | spec ## Business rules > Rules |
| BR-34 | persistence | When a reconnect uses the same key and token (new secret), the webhook and mode are kept. | spec ## Business rules > Rules |
| BR-35 | state-transition | When Remove is clicked on a webhook already deleted in Trello (found missing before the delete, or Trello answers not found on the delete), the admin sees the notice "This webhook was already deleted in Trello", the dialog shows Not created, the board mode is unchanged and a Webhook board shows Switch to polling; no error and no success toast. | spec ## Business rules > Rules |
| BR-36 | conditional-display | When Reconnect opens while a webhook exists, the dialog says a new key or token removes it and sets Polling. | spec ## Business rules > Rules |
| BR-37 | conditional-display | When the admin clears the board while a webhook exists, the confirmation says the webhook stays on Trello and where to remove it. | spec ## Business rules > Rules |
| BR-38 | conditional-display | The Disconnect confirmation says the webhook is also removed from Trello, and to delete it there if Trello cannot be reached. | spec ## Business rules > Rules |

### Test cases

Provider texts below are the Trello plugin manifest texts and the generic dialog copy from the spec's "## UI and Storybook" (Copy sections); "Trello" stands for the provider display name. All cases start signed in as a project admin on a project, unless the Given says otherwise.

#### BR-1: Allowed origin with Copy

| Case | Type | Env | Given | Steps | Expected |
| ---- | ---- | --- | ----- | ----- | -------- |
| TC-1.1 | positive | mock | Project with no Trello connection; the provider list supplies the origin `https://desk.example.test` (public origin with a path `/app` configured elsewhere); clipboard permission granted | 1. Open Connections. 2. Open Connect for Trello. | A block labelled "Allowed origin" shows `https://desk.example.test` (scheme and host, no path), the help "Trello asks for it when you create the app. Add it to the app's allowed origins.", and a Copy button. |
| TC-1.2 | positive | mock | Same as TC-1.1 | 1. Open Connect for Trello. 2. Press Copy on the allowed origin. | The clipboard holds `https://desk.example.test`; the Copy control shows it copied. |
| TC-1.3 | positive | mock | A Trello connection exists | 1. Open the row menu. 2. Choose Reconnect. | The same "Allowed origin" block with Copy is shown. |

#### BR-2: Per-field help

| Case | Type | Env | Given | Steps | Expected |
| ---- | ---- | --- | ----- | ----- | -------- |
| TC-2.1 | positive | mock | No Trello connection | 1. Open Connect for Trello. | Fields appear in the order API key, API secret, API token. API key shows "In your Trello app, open Trello Auth and copy the API key." with the link "Open Trello's app page"; API secret shows "The Secret on the same page. Agent Desk uses it to check Trello's deliveries."; API token shows "Not the Secret. Create it for the API key above, select Allow, and paste it here." |
| TC-2.2 | positive | mock | A Trello connection exists | 1. Open Reconnect. | The same three help texts are shown. |
| TC-2.3 | positive | mock | A provider whose manifest declares no field help (fixture "Acme Board") | 1. Open Connect for Acme Board. | No help text of the Trello provider is shown; the fields show only their labels. |

#### BR-3: Valid values connect and create no webhook

| Case | Type | Env | Given | Steps | Expected |
| ---- | ---- | --- | ----- | ----- | -------- |
| TC-3.1 | positive | mock | No Trello connection; MSW accepts the values | 1. Open Connect for Trello. 2. Enter API key `key-abc`, API secret `secret-xyz`, API token `token-123`. 3. Press Connect. | The toast "Connected Trello." appears; the dialog closes; the connection row shows Working. |
| TC-3.2 | positive | mock | After TC-3.1 | 1. On Repository and board, open the board picker. 2. Open the row menu, choose Configure webhook. | The picker lists the boards; Configure webhook shows Not created (no webhook was created by connecting). |

#### BR-4: Refused value is named

| Case | Type | Env | Given | Steps | Expected |
| ---- | ---- | --- | ----- | ----- | -------- |
| TC-4.1 | negative | mock | MSW answers a refusal pointing at the API key | 1. Open Connect. 2. Fill valid-looking values. 3. Press Connect. | The API key field shows "Trello refused this API key."; no connection is added to the list. |
| TC-4.2 | negative | mock | MSW answers a refusal pointing at the token (key accepted) | 1. Open Connect. 2. Fill values. 3. Press Connect. | The API token field shows "Trello refused this token. Create it with Create token on Trello; the Secret is not the token."; nothing is added to the list. |
| TC-4.3 | negative | mock | MSW answers a refusal with no field | 1. Open Connect. 2. Fill values. 3. Press Connect. | A banner titled "Trello refused the key or token" with the body "Check both values. The Secret is not the token." is shown; no connection is added. |
| TC-4.4 | state | mock | Same as TC-4.1 | 1. Press Connect and get the refusal. 2. Look at the fields. | The API key text is still there; API token and API secret are empty. |
| TC-4.5 | negative | mock | MSW answers a refusal with no field and a provider fixture with no refusal text (Acme Board) | 1. Open Connect for Acme Board. 2. Fill values. 3. Press Connect. | The banner reads "Acme Board refused the details. Check them and try again." |

#### BR-5: Empty values

| Case | Type | Env | Given | Steps | Expected |
| ---- | ---- | --- | ----- | ----- | -------- |
| TC-5.1 | negative | mock | No Trello connection | 1. Open Connect. 2. Leave API key empty; fill secret and token. 3. Press Connect. | A field error shows on API key; no request to connect is sent; nothing is added. |
| TC-5.2 | negative | mock | Same | 1. Leave API secret empty; fill key and token. 2. Press Connect. | A field error shows on API secret; nothing is added. |
| TC-5.3 | negative | mock | Same | 1. Leave API token empty; fill key and secret. 2. Press Connect. | A field error shows on API token; nothing is added. |
| TC-5.4 | boundary | mock | Same | 1. Type only spaces in API secret; fill key and token. 2. Press Connect. | A field error shows on API secret; nothing is added (values are trimmed, spec ## Limits). |
| TC-5.5 | negative | mock | A Trello connection exists | 1. Open Reconnect. 2. Leave all fields empty. 3. Press Connect. | A field error shows on each of the three fields; the connection stays as it was. |

#### BR-6: Secret masked, required, never shown again

| Case | Type | Env | Given | Steps | Expected |
| ---- | ---- | --- | ----- | ----- | -------- |
| TC-6.1 | positive | mock | No Trello connection | 1. Open Connect. 2. Type `secret-xyz` in API secret. | The characters are masked (a password input); the hint "Stored encrypted. It is never shown again." is shown. |
| TC-6.2 | positive | mock | A Trello connection exists with a stored secret | 1. Open Reconnect. | The API secret field is empty; no stored value is shown. |
| TC-6.3 | negative | mock | Same | 1. Open Reconnect. 2. Fill key and token only. 3. Press Connect. | A field error shows on API secret (required on Reconnect); the connection is unchanged. |
| TC-6.4 | state | mock | Same | 1. Reconnect and get a refusal (TC-4.2 setup). 2. Look at the API secret field. | It is empty again. |

#### BR-8: Not-created dialog

| Case | Type | Env | Given | Steps | Expected |
| ---- | ---- | --- | ----- | ----- | -------- |
| TC-8.1 | positive | mock | Trello connection Working; board "Roadmap" picked; MSW reports no webhook | 1. Open the row menu. 2. Choose Configure webhook. | The title is "Configure webhook". It shows Board "Roadmap", Webhook URL with a copy control, "Listens for" "card comments", Status "Not created", and the buttons Cancel and Create webhook. |
| TC-8.2 | positive | mock | Same | 1. Open Configure webhook. 2. Press the copy control by Webhook URL. | The clipboard holds the Webhook URL shown. |
| TC-8.3 | state | mock | Same, status read slow | 1. Open Configure webhook. | While reading, a skeleton with "Checking Trello…" shows; no Not created text and no Create webhook button yet. |
| TC-8.4 | positive | mock | Same | 1. Open Configure webhook. 2. Press Cancel. | The dialog closes; nothing is created. |

#### BR-9: Active dialog, no second webhook

| Case | Type | Env | Given | Steps | Expected |
| ---- | ---- | --- | ----- | ----- | -------- |
| TC-9.1 | positive | mock | A webhook exists for the current board "Roadmap" | 1. Open Configure webhook. | Status "Active on Trello", read-only; buttons "Remove from Trello" and Close; no Create webhook button. |
| TC-9.2 | negative | mock | Same | 1. Open Configure webhook. 2. Look for a way to create. | None is offered; the board shows exactly one webhook row. |
| TC-9.3 | positive | mock | Same | 1. Press Close. | The dialog closes; nothing changed. |

#### BR-10: Create keeps the mode

| Case | Type | Env | Given | Steps | Expected |
| ---- | ---- | --- | ----- | ----- | -------- |
| TC-10.1 | positive | mock | Board "Roadmap" on Polling; no webhook; MSW accepts create | 1. Open Configure webhook. 2. Press Create webhook. | The button shows "Creating…" then the toast "Webhook created." appears; the dialog stays open and shows "Active on Trello" with Remove from Trello and Close. |
| TC-10.2 | state | mock | After TC-10.1 | 1. Press Close. 2. Open the trigger mode switch on Repository and board. | The mode is still Polling; Webhook is selectable. |
| TC-10.3 | state | mock | Board on Polling; no webhook | 1. Open the trigger mode switch. | Webhook is not selectable. |
| TC-10.4 | negative | mock | MSW has a webhook for that URL and board already (the dialog opened before another admin created it) | 1. Open Configure webhook. 2. Press Create webhook. | The dialog shows one webhook, Active; no second row. |

#### BR-11: Webhook not selectable before create

Not e2e: the API refuses the switch, and a scripted MSW answer would prove only the stub; proved by API integration (spec ## Testing).

#### BR-12: Remove with confirm and cancel

| Case | Type | Env | Given | Steps | Expected |
| ---- | ---- | --- | ----- | ----- | -------- |
| TC-12.1 | positive | mock | Active webhook on "Roadmap"; board mode Webhook | 1. Open Configure webhook. 2. Press "Remove from Trello". | A confirmation "Remove the webhook from Trello? The board goes back to Polling." with Cancel (focused) and Remove. Nothing is deleted yet. |
| TC-12.2 | positive | mock | Same | 1. Press "Remove from Trello". 2. Press Remove. | The button shows "Removing…"; the toast "Webhook removed. The board is on Polling." appears; the dialog shows Not created; the trigger view shows Polling. |
| TC-12.3 | negative | mock | Same | 1. Press "Remove from Trello". 2. Press Cancel. | Back to Active on Trello; the mode is still Webhook; no toast. |
| TC-12.4 | negative | mock | Same, confirmation open | 1. Press Escape. | The dialog does not delete anything; the webhook is Active when reopened. |

#### BR-13: Deleted in Trello

| Case | Type | Env | Given | Steps | Expected |
| ---- | ---- | --- | ----- | ----- | -------- |
| TC-13.1 | persistence | mock | Webhook was Active; MSW now reports none (deleted in Trello) | 1. Open Configure webhook. | Status "Not created" with Create webhook. |
| TC-13.2 | state | mock | Same, board mode Webhook | 1. Open the trigger view on Repository and board. | The "Switch to polling" warning is shown (from the webhook-config spec); the saved mode is unchanged. |
| TC-13.3 | negative | mock | Same, board mode Polling | 1. Open the trigger view. | No Switch to polling warning. |

#### BR-14: Disconnect removes the webhook

Not e2e: removal at the provider crosses the API and plugin, and mock e2e only shows scripted answers; proved by API integration with `fake-board` and `plugins/trello/test/webhook.test.ts` (spec ## Testing).

#### BR-15: Old-board webhook

| Case | Type | Env | Given | Steps | Expected |
| ---- | ---- | --- | ----- | ----- | -------- |
| TC-15.1 | positive | mock | A webhook remains on old board "Backlog"; current board is "Roadmap" with none | 1. Open Configure webhook. | Status Not created for "Roadmap"; a row "A webhook is still on Backlog." with a Remove button (accessible name "Remove the webhook on Backlog"); Create webhook is enabled. |
| TC-15.2 | positive | mock | Same | 1. Press Remove on the Backlog row. 2. Read the confirmation. 3. Press Remove. | The confirmation reads "Remove the webhook on Backlog from Trello?" and does not mention Polling; after confirming the Backlog row is gone and the toast "Webhook removed." appears. |
| TC-15.3 | state | mock | Current board "Roadmap" has an Active webhook and mode Webhook; old-board webhook on "Backlog" | 1. Remove the Backlog webhook. | "Roadmap" stays Active on Trello; the mode stays Webhook. |
| TC-15.4 | positive | mock | Old-board webhook on "Backlog"; current board "Roadmap" with none | 1. Press Create webhook. | "Roadmap" becomes Active; the Backlog row is still listed with its Remove. |
| TC-15.5 | positive | mock | Board was cleared; webhook left on "Backlog" | 1. Open Configure webhook. | The Backlog row with its Remove is shown. |

#### BR-16: No board

| Case | Type | Env | Given | Steps | Expected |
| ---- | ---- | --- | ----- | ----- | -------- |
| TC-16.1 | negative | mock | Working connection; no board picked | 1. Open Configure webhook. | The text "Pick a board on Repository and board first." with a link to that screen; Create webhook is disabled or absent. |
| TC-16.2 | navigation | mock | Same | 1. Press the link in that text. | The Repository and board screen opens. |

#### BR-17: Create refused key or token

| Case | Type | Env | Given | Steps | Expected |
| ---- | ---- | --- | ----- | ----- | -------- |
| TC-17.1 | negative | mock | MSW answers create with credentials refused | 1. Open Configure webhook. 2. Press Create webhook. | The dialog shows "Trello refused the connection's credentials. Reconnect this connection."; status stays Not created; Create webhook is available again. |

#### BR-18: Secret not set

Not e2e: a connection without a secret cannot be made through the app; proved by API integration and component tests (spec ## Testing).

#### BR-19: Trello cannot reach the server

| Case | Type | Env | Given | Steps | Expected |
| ---- | ---- | --- | ----- | ----- | -------- |
| TC-19.1 | negative | mock | MSW answers create with "cannot reach Agent Desk" | 1. Open Configure webhook. 2. Press Create webhook. | The dialog shows "Trello could not reach Agent Desk. It needs a public address."; status stays Not created. |
| TC-19.2 | negative | mock | MSW answers create with no answer from Trello | 1. Press Create webhook. | The dialog shows "Trello did not answer. Try again."; status stays Not created. |

#### BR-20: Without connection:create

| Case | Type | Env | Given | Steps | Expected |
| ---- | ---- | --- | ----- | ----- | -------- |
| TC-20.1 | permission | mock | Signed in as a project admin with a Trello connection | 1. Open Connections. 2. Open the row menu. | The row menu has Configure webhook. |
| TC-20.2 | permission | mock | Signed in as a project member | 1. Go to the Connections page. | The page is not available to a member (ADR-0052); no Configure webhook menu item is reachable. |
| TC-20.3 | permission | mock | Signed in as a project viewer | 1. Go to the Connections page. | Same as TC-20.2. |
| TC-20.4 | permission | mock | Signed in as an admin of project P1 only, with a Trello connection in P2 | 1. Go to the Connections page of P2. | The admin gets no Connections page and no menu item for P2 (project scope). |

The 403 answers are proved by API integration (spec ## Testing); mock e2e shows only the missing menu item.

#### BR-21: Other org or project

Not e2e: the 404 answer for another tenant is an API result; proved by API integration (spec ## Testing).

#### BR-22: Signed delivery starts a run

Not e2e: signature checks and run start cross the API, intake and plugin; proved by API integration (`webhooks.int.test.ts`) and `plugins/trello/test/webhook.test.ts` (spec ## Testing).

#### BR-23: No key of its own

| Case | Type | Env | Given | Steps | Expected |
| ---- | ---- | --- | ----- | ----- | -------- |
| TC-23.1 | positive | mock | MSW lists a Trello connection with no key of its own (needs reconnect) | 1. Open Connections. | The row shows Needs reconnect. |
| TC-23.2 | negative | mock | MSW lists a Trello connection with key and token | 1. Open Connections. | The row shows Working, not Needs reconnect. |
| TC-23.3 | positive | mock | Same as TC-23.1 | 1. Open the row menu. 2. Choose Reconnect. | The Reconnect dialog opens with three empty fields. |

#### BR-25: Polling board starts a run with no webhook

Not e2e: starting a run from a comment crosses intake and workflow; proved by API integration (`webhooks.int.test.ts`) (spec ## Testing).

#### BR-26: Trello does not answer on Connect

| Case | Type | Env | Given | Steps | Expected |
| ---- | ---- | --- | ----- | ----- | -------- |
| TC-26.1 | negative | mock | MSW answers connect with "provider unavailable" | 1. Open Connect. 2. Fill values. 3. Press Connect. | A banner "Trello did not answer. Try again in a moment." shows; it does not say "refused"; no connection is added. |
| TC-26.2 | state | mock | Same | 1. After TC-26.1 press Connect again with MSW now accepting. | The toast "Connected Trello." appears. |

#### BR-27: Create token on Trello link

| Case | Type | Env | Given | Steps | Expected |
| ---- | ---- | --- | ----- | ----- | -------- |
| TC-27.1 | negative | mock | Connect dialog open, API key empty | 1. Look at the API token help. | "Enter the API key to get the link." is shown and no "Create token on Trello" link exists. |
| TC-27.2 | positive | mock | Same | 1. Type API key `abc123`. | The link "Create token on Trello" appears; it opens in a new tab (`noopener noreferrer`), host `trello.com`, carries `key=abc123`, read and write scope and no expiry. |
| TC-27.3 | boundary | mock | Same | 1. Type API key `a&b c`. | The link carries the key URL-encoded (`a%26b%20c`); no extra query parameter is created. |
| TC-27.4 | negative | mock | Same | 1. Type a key, a token and a secret. 2. Inspect the link. | The link holds the key only; the token and secret are not in it. |
| TC-27.5 | negative | mock | Key typed then cleared | 1. Type a key. 2. Clear it. | The link disappears and the hint returns. |

#### BR-29: Remove fails

| Case | Type | Env | Given | Steps | Expected |
| ---- | ---- | --- | ----- | ----- | -------- |
| TC-29.1 | negative | mock | Active webhook, mode Webhook; MSW fails the delete | 1. Press "Remove from Trello". 2. Press Remove. | "Could not remove the webhook. Nothing was changed. Try again." is shown; status stays Active on Trello; the trigger view still shows Webhook. |
| TC-29.2 | state | mock | Same | 1. After TC-29.1 press Remove again with MSW accepting. | The toast "Webhook removed. The board is on Polling." appears; status Not created. |

#### BR-30: Status check fails

| Case | Type | Env | Given | Steps | Expected |
| ---- | ---- | --- | ----- | ----- | -------- |
| TC-30.1 | negative | mock | MSW fails the status read | 1. Open Configure webhook. | "Could not check the webhook at Trello." with Try again; no Not created text; no Create webhook or Remove buttons. |
| TC-30.2 | state | mock | Same, then MSW recovers with no webhook | 1. Press Try again. | The dialog shows Not created with Create webhook. |

#### BR-31: Disconnect with Trello unreachable

Not e2e: the removal at the provider is an API behaviour; proved by API integration with `fake-board` (spec ## Testing).

#### BR-32: Board change gives Polling

Not e2e: the mode change on a board change is an API rule; proved by API integration (`projects.int.test.ts`) (spec ## Testing).

#### BR-33: Reconnect with new key or token

Not e2e: removal with the old token and the mode change are provider and API behaviour; proved by API integration with `fake-board` (spec ## Testing).

#### BR-34: Same key and token keeps the webhook

Not e2e: proved by API integration with `fake-board` (spec ## Testing).

#### BR-35: Remove on an already deleted webhook

| Case | Type | Env | Given | Steps | Expected |
| ---- | ---- | --- | ----- | ----- | -------- |
| TC-35.1 | state | mock | Active webhook, mode Webhook; the webhook is deleted in Trello after the dialog read it; MSW answers the delete with not found | 1. Press "Remove from Trello". 2. Press Remove. | A notice "This webhook was already deleted in Trello" is shown; the dialog shows Not created; no error text and no success toast. |
| TC-35.2 | state | mock | Same | 1. After TC-35.1 close the dialog. 2. Open the trigger view. | The saved mode is still Webhook and the Switch to polling warning is shown. |
| TC-35.3 | state | mock | Same but board mode Polling | 1. Press Remove, then Remove. | The notice and Not created show as in TC-35.1; the mode stays Polling. |
| TC-35.4 | state | mock | Old-board webhook on "Backlog" already deleted in Trello | 1. Press Remove on the Backlog row. 2. Press Remove. | The same notice is shown; the Backlog row is gone; the current board's status and mode are unchanged. |

#### BR-36: Reconnect warning while a webhook exists

| Case | Type | Env | Given | Steps | Expected |
| ---- | ---- | --- | ----- | ----- | -------- |
| TC-36.1 | positive | mock | A webhook is configured on the current board | 1. Open Reconnect. | The note "New credentials remove the webhook and set the board to Polling. Create it again with Configure webhook. If the old credentials no longer work, delete the old webhook at Trello." shows before submit. |
| TC-36.2 | negative | mock | No webhook configured | 1. Open Reconnect. | The note is not shown. |
| TC-36.3 | negative | mock | Webhook configured; Connect dialog for a first connection of another project with none | 1. Open Connect. | No reconnect note is shown. |

#### BR-37: Clear-board note

| Case | Type | Env | Given | Steps | Expected |
| ---- | ---- | --- | ----- | ----- | -------- |
| TC-37.1 | positive | mock | A webhook exists for the current board | 1. On Repository and board, press Clear board. | The confirmation includes "The webhook stays at Trello. Remove it with Configure webhook on Connections." |
| TC-37.2 | negative | mock | Current board has no webhook | 1. Press Clear board. | The confirmation does not include that note. |
| TC-37.3 | negative | mock | A webhook exists | 1. Press Clear board. 2. Press Cancel. | The board is still picked. |

#### BR-38: Disconnect confirmation note

| Case | Type | Env | Given | Steps | Expected |
| ---- | ---- | --- | ----- | ----- | -------- |
| TC-38.1 | positive | mock | Trello connection with a managed webhook capability | 1. Open the row menu. 2. Choose Disconnect. | The confirmation includes "Agent Desk also removes its webhook from Trello. If Trello cannot be reached, delete it there." |
| TC-38.2 | negative | mock | A provider fixture with no managed webhook (Acme Board manual) | 1. Choose Disconnect. | The note is not shown. |
| TC-38.3 | state | mock | Same as TC-38.1 | 1. Confirm Disconnect. | The connection leaves the list. |

### Open questions

- Q1 (BR-5, TC-5.1 to TC-5.5): no source states the text of the empty-field error. Until answered, the case asserts an error shows on the named field and nothing is saved.
- Q2 (BR-13, TC-13.2, TC-35.2): the exact wording of the "Switch to polling" warning is in the webhook-config spec, which this plan did not read. Until answered, the case asserts a warning naming Switch to polling shows.
- Q3 (BR-20, TC-20.2, TC-20.3): no source says whether a member or viewer is redirected or sees a "not available" page. Until answered, the case asserts the Connections page and its menu are not reachable.
- Q4 (BR-1, TC-1.1): no source says what the origin looks like when the configured public origin has a path; the case uses the rule's "scheme and host, no path".
- Q5 (BR-15, TC-15.5): the spec says clearing counts as a board change but states no wording for the cleared state beyond the leftover row; the case asserts only that row.
- Q6 (BR-10, TC-10.2): the trigger view's label and location of the mode switch ("Webhook", "Polling") are not stated in the sources read; the case describes it as the trigger mode switch.
