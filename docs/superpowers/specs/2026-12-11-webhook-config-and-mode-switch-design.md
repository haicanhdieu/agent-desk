<!-- dev-plan: kind=spec id=webhook-config-and-mode-switch rev=1 hash=33893dcc61af source=issue#465 -->
# Webhook configuration and trigger mode switch design

Status: draft. Sensitive paths: webhooks (intake and webhook configuration), secrets/tokens (webhook secret in SecretStore), migrations (0069), RLS/withOrg (connection and project scope).
Source: issue #465

## Summary

Git identity (GitHub App or token) and the trigger (Webhook or polling) are tangled: the GitHub App connect form asks for webhook data, a random secret nobody sees is saved when it is left empty, and a side saved as Webhook can lose its mode selector. After this change, connect holds identity and credentials only. Webhooks are set up by hand for every provider through a new **Configure webhook** dialog, and Agent Desk creates no webhook at any provider. Both the Repository and Board sections always show the Webhook / Polling switcher; Webhook is enabled only when the connection's webhook is ready (configuration saved in the dialog).

## Business rules

Confirmed by the human at planning time.

### Goal

Split identity from trigger. A connection has an identity; its webhook is configured manually in a dialog; the Repository and Board sections always show a Webhook / Polling switcher, with Webhook enabled only once the webhook is ready.

### Actors

| Actor                                                          | May do                                                                                                                  |
| -------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------- |
| Project member who holds `connection:create` (project level)   | Sees Configure webhook; views and saves the webhook configuration; changes a side's trigger mode.                       |
| Member or viewer without `connection:create`                   | Sees the switcher and the ready / not-ready state; cannot change it; sees no Configure webhook item and no dialog link. |
| User of another org or project                                 | Gets 404 on view and save.                                                                                              |

### Rules

Surface: UI for all rules; BR-6, BR-12 and BR-22 also reach the API (the UI hides the control, the API is the authority).

| Id    | Category    | Rule                                                                                                                                                                                              |
| ----- | ----------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| BR-1  | display     | When an admin opens the Connect dialog for any provider (GitHub App included), there is no Webhook secret field.                                                                                  |
| BR-2  | display     | When an admin opens the `...` menu of a connected connection, it lists Reconnect, Provider users, Configure webhook and Disconnect; Register again is gone.                                       |
| BR-3  | display     | When an admin opens Configure webhook, they see a read-only Webhook URL and provider values, each with a copy button, and an editable secret field with Generate and Copy.                        |
| BR-4  | validation  | When an admin saves a typed or generated secret, the dialog closes, the connection is ready, and on reopen the secret is masked and the field empty.                                             |
| BR-5  | validation  | When an admin saves an empty secret or one under 16 characters, they see an error in the dialog and nothing is saved.                                                                            |
| BR-6  | permission  | When a member or viewer (no `connection:create`) looks for Configure webhook, they see no menu item; a direct view or save request returns 403.                                                  |
| BR-7  | state       | When an admin saves a new secret, it replaces the old one: a delivery signed with the old secret is rejected and one signed with the new secret is accepted.                                      |
| BR-8  | display     | When the connection is not ready, both the Repository and Board sections show the switcher with Webhook disabled and an (i) beside it; Polling is selectable.                                    |
| BR-9  | display     | When a user hovers, keyboard-focuses or taps the (i), a tooltip explains how to set up the webhook and points to Configure webhook.                                                              |
| BR-10 | state       | When a side is saved as Webhook but the connection is not ready, the switcher still shows, Polling can be picked, and the warning clears after reload.                                           |
| BR-11 | state       | When the connection is ready, both options are enabled on both sections.                                                                                                                         |
| BR-12 | validation  | When a user saves Webhook on a side of a not-ready connection, the request is refused with 400 naming the side's field and the mode stays unchanged.                                             |
| BR-13 | display     | When both sections use the same connection, both switchers move together and the (i) beside each says the change applies to both.                                                                              |
| BR-14 | display     | When the warning banner is shown, it is readable (wrapped, not one word per line) and Switch to polling works.                                                                                   |
| BR-15 | state       | When a connection already has a registered webhook, it shows as ready and deliveries still work.                                                                                                  |
| BR-16 | state       | When a GitHub App connection made before this change has no registered webhook, it shows as not ready; its sides saved as Webhook keep delivering until an admin saves the dialog or switches.   |
| BR-17 | display     | When the dialog opens, the last event time is shown as information; having no event does not make the connection not ready.                                                                      |
| BR-18 | side-effect | When a side is saved as Webhook, Agent Desk makes no call to the provider; the next real delivery starts a run.                                                                                   |
| BR-19 | display     | When an admin opens Configure webhook for Trello, the dialog shows the API steps to create the webhook, with placeholders for key and token only.                                               |
| BR-20 | state       | When an admin connects a GitHub App, no webhook secret is asked or saved, and the connection starts not ready.                                                                                   |
| BR-21 | side-effect | When a connection is disconnected, its webhook configuration is removed.                                                                                                                          |
| BR-22 | permission  | When a user of another org or project views or saves a webhook configuration, they get 404.                                                                                                       |
| BR-23 | display     | When a member without `connection:create` opens the Repository and board page, they see the switcher and the ready state but cannot change it and see no dialog link.                           |

### Not observable

None.

### States

- Connection webhook "ready" means: a configuration was saved in the dialog, or a registered webhook row already existed before this change. A random secret saved automatically at connect time and never seen by anyone does not count as ready.
- Every existing GitHub App connection starts not ready (human answer, Round 1 T1: "yes"), even if a secret was typed in the old form; an admin saves the dialog once. Connections with a registered webhook row stay ready.
- Side mode Webhook to Polling is always allowed. Polling to Webhook is allowed only when the connection is ready (otherwise 400, same pattern as ADR-0050 BR-7).
- A side already saved as Webhook on a not-ready connection keeps delivering; intake does not look at the ready flag.

### Limits and validation

- Webhook secret: typed by the user or generated; required; minimum 16 and maximum 256 characters (Agent call: limits chosen in the business area). Masked after save, never read back, never logged.
- Generated secret: random value made in the browser.

### Edge cases

- Saved Webhook but not ready: the switcher shows, Polling is pickable.
- Shared connection (repository and board on the same connection): both sides move together.
- Rotating the secret replaces the old one.
- Disconnect removes the configuration; reconnect keeps it (Agent call: reconnect keeps the existing configuration).
- Trello signs with the deployment API secret, so its dialog has no secret field.

### Tenancy and permission

- The connection is project-scoped. Viewing and saving the webhook configuration need `connection:create` at project level (both GET and PUT; human answer, Round 1 T2: only people who can change the connection see Configure webhook). No new permission; `access.ts` and roles do not change.
- Data is read and written through `withOrg` and filtered by `project_id`. Another org's or project's connection returns 404; a role without the permission returns 403 before any id lookup.
- The secret never appears in logs, audit entries, events, errors or responses.

### Lifecycle, compatibility and side effects

- One configuration per connection: saved by the dialog, replaced by saving again, removed on disconnect, kept on reconnect. Changes are audited without the secret value.
- Agent Desk no longer creates or checks a webhook at any provider; the Register again action is removed.
- Existing connections and projects keep working: registered webhooks stay ready, Webhook sides keep delivering.
- The webhook list of values comes from the provider plugin manifest, so generic code holds no provider-specific values.
- Amends ADR-0050 and ADR-0052; relates to ADR-0013.

### Out of scope

Setting up the webhook on the provider side: Agent Desk does not create or change webhooks at any provider; the user does that at the provider.

## Architecture

Confirmed by the human at planning time.

### Overview

```mermaid
flowchart LR
    WEB["Configure webhook dialog, switcher, menu (apps/web)"] -->|"GET/PUT webhook-configuration, PATCH project"| API["ConnectionsService, ProjectsService, controllers (apps/api)"]
    API -->|"ready rule, setWebhookSecret"| CORE["trigger-modes, plugin host (packages/core)"]
    CORE -->|"manifest webhookSetup"| PLUG["provider plugins (plugins/*)"]
    API -->|"webhook_configured_at"| DB[("connections (packages/db)")]
    API -->|"webhook secret"| SS["SecretStore"]
    PROV["provider webhook delivery"] -->|"signed event"| INTAKE["intake /webhooks/:provider/:orgId/:connectionId (apps/api)"]
    INTAKE --> SS
    WORKER["webhook-check workflow (apps/worker)"] -.->|"no longer started, kept as no-op"| API
    classDef new fill:#d4f5d4
    classDef changed fill:#fff3c4
    class WEB,API,CORE,PLUG,DB changed
```

- `packages/contracts`: webhook configuration schemas, route `projectConnections.webhookConfiguration{Get,Replace}`, trimmed connection and side DTOs.
- `packages/db`: one column and migration 0069.
- `packages/core`: `trigger-modes.ts` becomes a pure "ready" rule; `webhook-registration.ts` is deleted; the plugin host gets `setWebhookSecret`.
- Plugin SDK and plugins: manifest field `webhookSetup` (provider data).
- `apps/api`: ConnectionsService, controller and `routeAccess`; ProjectsService drops registration.
- `apps/worker`: webhook check stopped (see Other decisions).
- `apps/web`: dialog, menu item, switcher.
- Runner and Kubernetes: no change.
- Provider adapters (rule 3): `webhookSetup` lives in each plugin manifest (github: events "Issue comments"; gitlab, jira, trello, fake: their own; trello: `usesSecret` false plus API steps with `<your key>` and `<your token>` placeholders). The host builds the URL from `PUBLIC_ORIGIN` plus the existing path. The `webhookSecret` field is removed from the github manifest; connect no longer generates a random webhook secret (the host stops writing one; reconnect keeps an existing one).
- Plugin SDK 2.2.0 is additive: `ProviderManifest.webhookSetup`; `registerWebhookTarget` and `registerWebhook` stay in the SDK type, deprecated and never called by the host (third-party compatibility); no SDK major bump.

### Data model

Migration: 0069 adds `connections.webhook_configured_at`.

```mermaid
erDiagram
    CONNECTIONS ||--o| WEBHOOK_SECRET : "SecretStore entry (not in Postgres)"
    CONNECTIONS ||--o{ WEBHOOK_TARGETS : "legacy, read only by backfill"
```

#### connections (changed; scope: org, owned by a project)

| Field                 | Type        | Null | Default | Key / index | Change | Notes                                                                                                         |
| --------------------- | ----------- | ---- | ------- | ----------- | ------ | ------------------------------------------------------------------------------------------------------------- |
| webhook_configured_at | timestamptz | yes  | none    | none        | added  | Set when the dialog saves. Backfill sets it to now for connections with a `webhook_targets` row of status `registered`. |

RLS: unchanged (same policy through `connections`; access through `withOrg` plus the project owner check).

Backfill (Agent call: App connections with a typed secret cannot be told from the random one, because the secret is in SecretStore, not Postgres, so they start not ready; their saved Webhook sides keep delivering and the admin saves the dialog once). Confirmed by the human, Round 1 T1.

The `webhook_targets` table and `connections.webhook_reason` stay, unused (an applied migration is never edited); they are dropped in a later release, as 0067 did.

### API

| Method | Path                                                                  | Who may call it                              | Request                    | Response                                                                                | Contract                                              |
| ------ | --------------------------------------------------------------------- | -------------------------------------------- | -------------------------- | --------------------------------------------------------------------------------------- | ----------------------------------------------------- |
| GET    | `/api/projects/:projectId/connections/:connectionId/webhook-configuration` | `connection:create`, project level           | none                       | `WebhookConfigurationDto`: url, values[{label,value}], steps[], usesSecret, configured, configuredAt, lastEventAt; never the secret | `routes.projectConnections.webhookConfigurationGet`   |
| PUT    | `/api/projects/:projectId/connections/:connectionId/webhook-configuration` | `connection:create`, project level           | `{secret}`, 16 to 256 chars | same DTO, 200; secret written to SecretStore, then `webhook_configured_at` set; idempotent | `routes.projectConnections.webhookConfigurationReplace` |
| PATCH  | `/api/projects/:projectId` (existing)                                 | existing                                     | existing                   | 400 `webhook_not_configured` when switching a side TO webhook on a not-ready connection; leaving an existing webhook side alone is allowed | existing, changed                                     |
| POST   | `/api/projects/:projectId/connection/poll` (existing)                 | existing                                     | existing                   | Register-again branch removed; on a webhook side returns 409 "switch to polling to check on demand" | existing, changed                                     |
| POST   | `/webhooks/:provider/:orgId/:connectionId` (existing public intake)   | provider signature                           | provider payload           | unchanged; signature verified in constant time before any side effect; when the plugin declares `usesSecret:false` the controller passes a null secret instead of returning 401 on a missing secret | existing, changed                                     |

Guard order for the new routes (ADR-0036): org membership, permission (403, before any id lookup), connection-in-project (404), no `any`/`own`. Both routes get a `routeAccess` entry run through `checkTenantAccess`. The secret is never logged (confirm `redactBody` covers `secret`). Agent call: random generation happens in the browser (`crypto.getRandomValues`), so there is no extra endpoint.

Contract changes (Agent call: breaking, accepted because the web app is the only in-repo consumer, rule 1):

- New `WebhookConfigurationDto`, `UpdateWebhookConfigurationRequest`.
- `ConnectionDto.webhook` becomes `{available, configured, configuredAt}`.
- `TriggerSideDto` and `ProjectConnectionDto`: drop `delivery` and `registration`; add `webhookReady {ready, reason}`; `modes` stays `[webhook, polling]` whenever the plugin supports webhook.
- `RepoDto.webhookReason` and `BoardDto.webhookReason` narrow to the new enum `WebhookNotReady` (`not_configured`, `deployment_not_ready`).
- `ProviderDto.webhookSetup` is added.
- `RegistrationDto`, `WebhookDelivery`, `WebhookRegistrationStatus` and the old `WebhookReason` are removed.

Naming: the new paths follow `docs/conventions/backend.md` §12 (a singular document, one per connection). The existing paths are kept as they are; the public intake path carries the org id as today.

### Folder structure

From the architecture area's `FILES:` list (A added, M changed, D deleted).

```text
packages/contracts/
└── src/
    ├── enums.ts                       # M  WebhookNotReady enum; old webhook enums removed
    ├── routes.ts                      # M  projectConnections.webhookConfiguration{Get,Replace}
    ├── route-access.ts                # M  routeAccess for the new routes
    ├── route-access.test.ts           # M
    ├── role-matrix.test.ts            # M
    └── schemas/
        ├── connections.ts             # M  WebhookConfigurationDto, UpdateWebhookConfigurationRequest, ConnectionDto.webhook
        ├── projects.ts                # M  webhookReady, drop delivery and registration
        └── providers.ts               # M  ProviderDto.webhookSetup

packages/plugin-sdk/
├── src/
│   ├── manifest.ts                    # M  ProviderManifest.webhookSetup
│   ├── plugins.ts                     # M  registerWebhook* deprecated
│   ├── version.ts                     # M  2.2.0
│   └── testkit/checks.ts              # M
└── test/testkit.test.ts               # M

packages/db/
├── src/schema/app.ts                  # M  connections.webhook_configured_at
├── migrations/
│   ├── 0069_webhook_configured.sql    # A  column and backfill
│   └── meta/_journal.json             # M  (and snapshot)
└── test/                              # M  migrate and RLS int tests (backfill, RLS)

packages/core/
├── src/
│   ├── providers/
│   │   ├── trigger-modes.ts           # M  pure ready rule
│   │   ├── host.ts                    # M  setWebhookSecret
│   │   ├── index.ts                   # M
│   │   ├── to-dto.ts                  # M
│   │   └── webhook-registration.ts    # D
│   └── temporal-names.ts              # M
└── test/providers/
    ├── webhook-registration.int.test.ts  # D
    ├── trigger-modes.test.ts          # M  ready rule, it.each
    └── host.test.ts                   # M

apps/api/
├── src/
│   ├── connections/
│   │   ├── connections.controller.ts  # M  webhook-configuration GET and PUT
│   │   └── connections.service.ts     # M  no random secret on connect; get/put; disconnect removes config
│   ├── projects/
│   │   ├── projects.service.ts        # M  drops registration; 400 webhook_not_configured
│   │   └── project-schedules.ts       # M
│   └── intake/webhooks.controller.ts  # M  usesSecret false passes null secret
└── test/
    ├── authz.int.test.ts              # M
    ├── scope.int.test.ts              # M
    ├── audit.int.test.ts              # M
    ├── providers.int.test.ts          # M
    ├── projects.int.test.ts           # M
    └── webhook-configuration.int.test.ts  # A

apps/worker/
└── src/
    ├── main.ts                        # M  boot no longer starts webhook check
    ├── webhook-check-boot.ts          # M
    ├── workflows/
    │   ├── webhook-check.workflow.ts  # M  no-op, kept
    │   ├── schedules.workflow.ts      # M
    │   └── index.ts                   # M
    └── activities/
        ├── webhook-check.activity.ts  # M
        ├── reconcile.activity.ts      # M  startLostWebhookChecks behind patched id
        ├── index.ts                   # M
        └── types.ts                   # M
    (plus the webhook-check, reconcile, schedules and main-boot tests: M)

plugins/
├── github/
│   ├── src/manifest.ts                # M  webhookSetup; webhookSecret field removed
│   ├── src/connect.ts                 # M
│   └── test/connect.test.ts           # M
├── gitlab/ (src/manifest.ts, src/connect.ts, test/connect.test.ts)  # M
├── jira/ (src/manifest.ts, src/connect.ts, test/connect.test.ts)    # M
├── trello/ (src/manifest.ts, src/connect.ts, test/connect.test.ts)  # M  usesSecret false, API steps
└── fake/ (src/manifest.ts, src/connect.ts, test/connect.test.ts)    # M

apps/web/
├── src/
│   ├── components/
│   │   ├── WebhookConfigDialog.tsx    # A  (+ .stories.tsx, .test.tsx)
│   │   ├── CopyValue.tsx              # A  (+ story)
│   │   ├── InfoTip.tsx                # A  (+ story)
│   │   ├── TriggerModeSetting.tsx     # M  (+ stories, test)
│   │   └── ConnectionRow.tsx          # M  (+ stories)
│   ├── screens/
│   │   ├── DeskAgentPanels.tsx        # M
│   │   ├── DeskAgent.tsx              # M
│   │   ├── SetupReady.tsx             # M
│   │   └── connections.stories.tsx    # M
│   ├── app/routes/
│   │   ├── o.$org.p.$project.desk.connections.tsx  # M
│   │   └── o.$org.p.$project.desk.agent.tsx        # M
│   ├── features/
│   │   ├── connections/queries.ts     # M
│   │   ├── connections/mutations.ts   # M
│   │   ├── projects/map.ts            # M
│   │   ├── setup/map.ts               # M
│   │   ├── desk/mutations.ts          # M  registerAgain removed
│   │   └── desk/agent.tabs.route.test.tsx  # M  bug 1 failing test first
│   └── mocks/
│       ├── msw/{handlers,connections,db,scenarios,shellScenarios,contract.test}.ts   # M
│       └── dto/{connections,providers,projects}.ts      # M
└── e2e/
    ├── mock/{repo-board-sections,project-connections,trigger,connect-methods}.spec.ts  # M  A spec for the dialog
    └── local/{trigger-mode,rbac-triggers,connection-health,rbac-project-admin-desk}.spec.ts    # M  A member-denied spec

docs/
├── adr/0053-manual-webhook-configuration.md   # A  amends ADR-0050 and ADR-0052
└── runbooks/
    ├── connect-github-app-local.md    # M
    ├── connect-gitlab.md              # M
    ├── connect-jira.md                # M
    └── connect-trello.md              # M
```

### Third-party libraries

| Library | New or existing | Used for | Approval |
| ------- | --------------- | -------- | -------- |
| zod, TanStack Query, design system | existing | schemas, data, dialog components | existing |

No new library.

### Services and integrations

| Service    | New or existing | How it is used                                                                 |
| ---------- | --------------- | ------------------------------------------------------------------------------ |
| SecretStore | existing        | Webhook secret under `connectionWebhookSecretName`; put-only, masked, never in DTOs, logs, audit or errors |
| Postgres   | existing        | `connections.webhook_configured_at`                                            |
| Temporal   | existing        | Webhook check workflow no longer started                                       |
| Provider APIs | existing     | No webhook call at any provider                                                |

### Configuration

No config change. No new env var; `FAKE_WEBHOOK_SECRET` stays for the fake provider.

### Other decisions

- Worker (Agent call: deleting the webhook-check workflow outright is replay-unsafe): stop starting it (boot `ensureWebhookChecks`, reconcile `startLostWebhookChecks` behind a new `patched` id, API reconnect `recheckWebhooks`) and keep the workflow type and activities registered as a no-op this release; remove next release. Poll and intake workflows are unchanged.
- Events: no stream change; `lastEventAt` is read from `inbound_events` as today; project SSE unaffected.
- Failure: no provider call on save, so no partial failure; the secret is written first, then the flag; a failed flag write leaves the connection not ready and retry is safe (PUT is idempotent). Reads are per connection.
- Sensitive paths: webhooks, secrets, migration, RLS: `review:sensitive`.
- ADR needed: new ADR 0053 amending ADR-0050 and ADR-0052 (manual webhook setup, "ready" means configured, delivery and registration retired).

## UI and Storybook

Screens and components this changes:

- New `WebhookConfigDialog` (built on ds Dialog, Field, TextInput, Button), opened from the `...` menu of `ConnectionRow` on the project and org connections pages. States: default, loading values (skeleton), error loading, saving, save error (error inside the dialog, input kept), saved-masked ("A secret is saved"), empty (not yet configured), Trello with steps (secret field hidden when `usesSecret` is false). No read-only viewer state (human answer, Round 1 T2).
- New `CopyValue` (value plus copy button) and `InfoTip` ((i) button opening a ds Popover on click, focus and hover).
- Changed `ConnectionRow`: Configure webhook item and `onConfigureWebhook`, shown only when `canManage` (holders of `connection:create`).
- Changed `TriggerModeSetting`: always renders the SegmentedControl, per-option disabled, the `modes.length>1` text branch removed. States: webhook ready, not ready, saved-webhook-not-ready, saving, error, read-only (members keep the read-only text).
- Changed `DeskAgentPanels` (Repository and board, `desk/agent?tab=github`): Register again dropped; banner uses `actionsPlacement="below"` so text is not squashed (cause to confirm in build).
- Changed `ConnectDialog`: webhook field gone (data-driven from the manifest).

User flows:

- Configure: `...` menu, Configure webhook, dialog shows read-only values with Copy and a secret field with Generate and Copy, Save. Save ok: dialog closes, the connection counts as ready, toast. Save fail: error inside the dialog, input kept. The secret value is cleared when the dialog closes or a save fails with a secret error.
- Switcher: Webhook disabled with (i) when not ready; a side saved as Webhook but not ready still shows the switcher and Polling is pickable; both sections move together on a shared connection. Saving Webhook on a not-ready connection returns 400 `webhook_not_configured`, shown as the side's error line.
- Last event time is shown in the dialog as information.

Copy (Agent call: follows the wording style of the existing boards; provider name is interpolated):

- Menu item "Configure webhook". Dialog title "Configure webhook". Lead: "Webhooks are set up by hand. Put these values in {Provider}, then save your secret here."
- Read-only heading "Put these in {Provider}". Labels "Webhook URL" and "Events to subscribe to" (value from the plugin, e.g. "Issue comments"). Per-value copy button aria-label "Copy {label}".
- Secret section: label "Webhook secret"; help "Use the same secret in {Provider}. Type your own or generate one."; buttons "Generate" and "Copy secret"; status "Copied"; copy failure "Could not copy. Select the value and copy it by hand."
- Saved note (secret masked): "A secret is saved. Enter or generate a new one to replace it."
- Buttons "Save" and "Cancel". Toast on save "Webhook configured". Save error "Could not save the webhook configuration. Try again." Secret length error "The secret must be 16 to 256 characters." Load error "Could not load the webhook configuration." with "Try again".
- Last event (information): "Last event: {when}" or "No event received yet".
- Switcher tip (i), aria-label "Why is Webhook off?": `not_configured`: "Webhook is not ready. Configure it from the connection's menu on the Connections page: Configure webhook."; `deployment_not_ready`: "Webhooks are not set up on this deployment. Ask your operator, or use Polling."
- Shared hint: "Repository and board share this connection, so the change applies to both."
- One (i) always sits beside the mode control (not for read-only). It holds the mode help, the shared hint and the provider tip with its "Setup guide" link; these are no longer lines under the control. Its aria-label is "About trigger modes", or "Why is Webhook off?" with that reason first when Webhook is not ready.
- Side error for 400 `webhook_not_configured`: "Webhook is not configured for this connection yet. Configure it first, or use Polling."
- Trello steps (placeholders only): "1. Open the Trello API key page and note your key and token." "2. Create a token with read and write access." "3. Send POST https://api.trello.com/1/tokens/<your token>/webhooks/?key=<your key> with callbackURL set to the Webhook URL above, idModel set to your board id, and description set to Agent Desk." "4. Trello signs deliveries itself, so there is no secret to enter here." Replace <your key> and <your token> with your own; never paste them into Agent Desk.
- Banner action "Switch to polling".

Prototype: skipped by the human at planning time

**Blocker: Storybook first.** Before any task that implements this UI in `apps/web/src/{app,features}` or wires it to data starts, the related Storybook stories are added or updated and reviewed: every changed or new `ds/`, `components/` and `screens/` piece has a story for each state above (default, loading, empty, error, and the others the spec names), fed from `@/mocks` fixtures. Stories: `WebhookConfigDialog` (default, saving, error, saved, Trello), `CopyValue`, `InfoTip`, `TriggerModeSetting` (not-ready, saved-webhook-not-ready), `ConnectionRow` (menu with Configure webhook), `ConnectDialog` (no webhook secret), and the connections and desk screen stories. No UI implementation work begins until that is done.

Other UI decisions: tokens only, no new token; dialog like existing dialogs (`ConnectDialog.module.css`), scrolls inside the viewport with a fixed footer; read-only values wrap (mono, break-all) on phone. The secret is never cached (frontend.md §3); the new query and mutation invalidate the connections list, project connection keys and trigger view. Generate uses `crypto.getRandomValues` (no new dependency); the secret is validated by the contracts Zod schema. Accessibility: (i) is a real button with an aria-label that opens on click, Enter, Space, hover and focus, Escape closes and focus returns; the dialog uses `useFocusTrap` and returns focus to the `...` button; the disabled Webhook option keeps `aria-disabled` and is described by the (i) text; copy buttons have an aria-label per value.

## Testing

Confirmed by the human at planning time.

| Rule  | Behaviour                                             | Layer                                   | Where the test lives                                                                                          | E2E env |
| ----- | ----------------------------------------------------- | --------------------------------------- | ------------------------------------------------------------------------------------------------------------- | ------- |
| BR-1  | No webhook secret field in connect                    | unit, e2e                               | `plugins/github/test/connect.test.ts`, `plugins/github/test/contract.test.ts`; mock e2e connect-methods       | mock    |
| BR-2  | Menu items and Register again gone                    | component/story, e2e                    | `ConnectionRow` component test; mock e2e project-connections                                                  | mock    |
| BR-3  | Dialog read-only values, copy, secret field           | component/story, unit, e2e              | `WebhookConfigDialog` component test; Trello/plugin tests; mock e2e                                           | mock    |
| BR-4  | Save closes, ready, masked on reopen                  | integration, component/story, e2e       | `apps/api/test/connections.int.test.ts` (PUT); component test; mock e2e                                       | mock    |
| BR-5  | Empty or short secret rejected                        | contract, integration, component/story, e2e | contracts schema test; `apps/api/test/connections.int.test.ts` 400; component error; mock e2e `project-connections.spec.ts`                           | mock    |
| BR-6  | 403 for no `connection:create`; item hidden           | integration, component/story, e2e       | `apps/api/test/authz.int.test.ts` (connection:read-only role gets 403 on GET and PUT, before id lookup); `ConnectionRow` hidden; local e2e `rbac-triggers.spec.ts` | local   |
| BR-7  | New secret replaces old                               | integration, e2e                        | `apps/api/test/connections.int.test.ts`, `apps/api/test/webhooks.int.test.ts` (old signature rejected); local e2e | local   |
| BR-8  | Not ready: Webhook disabled with (i)                  | component/story, e2e                    | `TriggerModeSetting` and `InfoTip` component tests; route test; mock e2e                                      | mock    |
| BR-9  | (i) tooltip on hover, focus, tap                      | component/story, e2e                    | `InfoTip` component test (focus, Enter, Space, Escape); route test; mock e2e                                  | mock    |
| BR-10 | Saved Webhook not ready: switcher shows               | component/story, e2e                    | `apps/web/src/features/desk/agent.tabs.route.test.tsx` (failing test first); mock e2e                         | mock    |
| BR-11 | Ready: both options enabled                           | component/story, e2e                    | `TriggerModeSetting` and route test; mock e2e                                                                 | mock    |
| BR-12 | 400 on Webhook for not-ready connection               | integration, e2e                        | `apps/api/test/projects.int.test.ts`; local e2e                                                               | local   |
| BR-13 | Shared connection moves together, hint                | component/story, e2e                    | route test; mock e2e                                                                                          | mock    |
| BR-14 | Banner readable, Switch to polling works              | component/story, e2e                    | banner story and parity (layout); Switch to polling click in mock e2e                                         | mock    |
| BR-15 | Registered hook shows ready; delivery works           | integration, e2e                        | `packages/db/test/migrate.int.test.ts`, `apps/api/test/webhooks.int.test.ts`; local e2e                       | local   |
| BR-16 | App connection without hook not ready; still delivers | integration, e2e                        | `packages/db/test/migrate.int.test.ts`, `apps/api/test/webhooks.int.test.ts` (intake ignores the flag); local e2e | local |
| BR-17 | Last event time shown as information                  | integration, component/story            | `apps/api/test/connections.int.test.ts` (`lastEventAt`); component test                                       | —       |
| BR-18 | No provider call on save                              | integration, e2e                        | `apps/api/test/connections.int.test.ts`, `projects.int.test.ts` (zero fake-provider calls); local e2e (hooks empty, delivery starts a run) | local   |
| BR-19 | Trello steps with placeholders                        | unit, component/story, e2e              | trello plugin test; component test; mock e2e                                                                  | mock    |
| BR-20 | Connect asks no secret; starts not ready              | integration, unit, e2e                  | `apps/api/test/connections.int.test.ts`; plugin connect test; local e2e                                       | local   |
| BR-21 | Disconnect removes configuration                      | integration                             | `apps/api/test/connections.int.test.ts`                                                                       | —       |
| BR-22 | 404 for another org or project                        | integration, e2e                        | `apps/api/test/scope.int.test.ts` and `connections.int.test.ts` (other org, other project; admin on P1 gets nothing in P2); local e2e `rbac-project-admin-desk.spec.ts` | local |
| BR-23 | Member sees switcher and state, cannot change         | component/story, e2e                    | route and component test; mock e2e                                                                            | mock    |
| —     | Secret min 16 / max 256                               | contract, integration                   | contracts schema test; API 400                                                                                | —       |
| —     | Polling to Webhook 400 when not ready (ADR-0050 BR-7 pattern) | integration                     | `apps/api/test/projects.int.test.ts`                                                                          | —       |
| —     | Change audited without the secret value               | integration                             | audit-changes tests                                                                                           | —       |
| —     | Migration 0069 backfill                               | integration                             | `packages/db/test/migrate.int.test.ts`: App connection without registered row gives null; token connection with a `registered` `webhook_targets` row is set; connection with a failed or no row gives null; RLS leak in `rls.int.test.ts`; `connection-ownership-migration.int.test.ts` pattern | — |
| —     | Webhook check no longer started; old history replays  | integration, unit                       | keep `webhook-check.replay.test.ts` (patched id); update `main-boot.test.ts`, `reconcile.test.ts`, `webhook-check-boot.int.test.ts` to assert no start; keep `webhook-check.workflow` and activities tests while the code stays | — |
| —     | Core ready rule                                       | unit                                    | `trigger-modes.test.ts` rewritten (`it.each` over configured, unconfigured, deployment-not-ready); `webhook-registration.int.test.ts` deleted with its code | — |
| —     | Plugin SDK additive field and manifests               | unit, contract                          | plugin-sdk `schemas.test.ts`; `plugins/*/test/contract.test.ts` and `connect.test.ts` (github no `webhookSecret`)  | —       |
| —     | Contracts route table and DTOs                        | contract                                | route table entries with `routeAccess`; `ConnectionDto.webhook` and `webhookReady` schema tests; `apps/web/src/mocks/msw/contract.test.ts` | — |
| —     | Web components and a11y                               | component/story                         | `WebhookConfigDialog` states, `CopyValue` ("Copied" `role=status`), `InfoTip`, `TriggerModeSetting`; stories with axe; registerAgain tests removed; secret field cleared on close | — |

Bug-fix rule 9 applies: failing tests first. Bug 1 failing test: new case in `apps/web/src/features/desk/agent.tabs.route.test.tsx` (saved webhook, modes `['polling']`, radiogroup renders, Polling clickable). Bug 2 failing tests: `plugins/github/test/connect.test.ts` (manifest has no webhook secret field) and `apps/api/test/connections.int.test.ts` (connect saves no random secret, not ready).

### Not provable by e2e

- BR-14 layout: story and parity only (a DOM test cannot prove layout); the Switch to polling click is in mock e2e.
- BR-17 (last event time): a read of `inbound_events`; proved by API integration and component tests, e2e adds nothing.
- BR-21 (disconnect removes configuration): no visible state in e2e; proved by `connections.int.test.ts`.
- Real provider delivery: no network; fake provider plus `webhooks.int.test.ts` signature tests.
- Secret never in logs, audit or errors: API integration log-capture and redaction assertion.
- Migration backfill: `migrate.int.test.ts` (e2e cannot seed an old schema).
- Webhook-check replay safety: worker replay test.

E2E specs per rule: mock `connect-methods.spec.ts` and `project-connections.spec.ts` (BR-1, BR-2, BR-3, BR-4, BR-5, BR-19); local `rbac-triggers.spec.ts` (BR-6); local `trigger-mode.spec.ts` (BR-7, BR-12, BR-18, BR-20); mock `repo-board-sections.spec.ts` (BR-8, BR-9, BR-10, BR-11, BR-13, BR-14, BR-23, replacing the TC-5.x and Register again cases); local `connection-health.spec.ts` (BR-15, BR-16); local `rbac-project-admin-desk.spec.ts` (BR-22).

### Fakes and fixtures

- Existing: `plugins/fake` FakeStore and `/dev/fake/*` (hooks, webhook-outcome), `MemorySecretStore`, MSW with `onUnhandledRequest` error, Clock. The fake hook recording is used only to assert nothing is created (Agent call).
- New: an injectable secret generator (Agent call: deterministic generated secret in tests).
- New fixtures: `apps/web/src/mocks/dto/projects.ts`, `mocks/msw/connections.ts`, `shellScenarios.ts` states: ready, not ready, saved Webhook not ready, shared connection, configured, member without `connection:create`; parsed in `mocks/msw/contract.test.ts`.
- New stories: `WebhookConfigDialog`, `CopyValue`, `InfoTip`, `TriggerModeSetting`. Clipboard mocked in jsdom and granted in Playwright. Clock injected for last-event time; `InfoTip` tested via focus and keyboard, not hover timers; no real sleeps in worker tests (time-skipping env).

### Security tests

- GET and PUT webhook-configuration through the real guard and `withOrg`: allowed; 403 before lookup (including `connection:read` alone, since GET needs `connection:create` per T2); 404 other project (admin on P1 gets nothing in P2); 404 cross-org; one role e2e (BR-6, BR-22).
- Wrong signature rejected, constant-time; rotated secret invalidates the old one (BR-7).
- Secret absent from GET, logs, audit, errors and events; `redactBody` covers `secret`.
- Trello text has placeholders only (BR-19); provider values rendered escaped.

### Coverage risks

- Webhooks and secrets-tokens sensitive groups (90 lines / 85 branches): the new secret and configuration service needs every branch tested.
- Deleting `webhook-registration.ts` and its tests moves the baseline: raise with `--update`, never lower.
- Changed lines 80%: dialog, `InfoTip` and `TriggerModeSetting` need component tests, not only e2e.
- The no-op webhook-check code stays, so its tests stay.

## Agent calls

- Agent call: GET and PUT webhook-configuration both reuse the project-level `connection:create`; no `access.ts` or role change (architecture: ADR-0036; no migration for roles; settled by human answer T2).
- Agent call: secret length minimum 16, maximum 256 (business: bounds chosen for input validation).
- Agent call: reconnect keeps the existing webhook configuration (business: avoids forcing the admin to redo the setup).
- Agent call: contracts changes are breaking (architecture: web is the only in-repo consumer, rule 1).
- Agent call: App connections with a typed secret start not ready (architecture: the typed and random secrets cannot be told apart in SecretStore); confirmed by human answer T1.
- Agent call: random secret generated in the browser, no extra endpoint (architecture: no extra surface for the secret).
- Agent call: webhook check workflow kept as a no-op for one release (architecture: deleting it is replay-unsafe).
- Agent call: no new fake; the fake provider's hook-registration recording is removed or asserted empty (testing: existing fakes suffice).

## Open questions

None.
