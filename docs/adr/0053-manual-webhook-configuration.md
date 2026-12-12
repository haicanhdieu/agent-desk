# 0053. Manual webhook configuration; "ready" means configured

- Status: Accepted
- Exception and amendment in [0054](0054-managed-provider-webhooks.md): a provider with a managed webhook has Agent Desk create and remove it, and a Trello connect form takes a signing secret (BR-1 here)
- Date: 2026-12-11
- Source: [Webhook configuration and trigger mode switch design](../superpowers/specs/2026-12-11-webhook-config-and-mode-switch-design.md); [plan](../superpowers/plans/2026-12-11-webhook-config-and-mode-switch.md); issue #465
- Amends: [0050](0050-trigger-mode-per-side-and-on-demand-webhooks.md) (webhooks are no longer registered on demand), [0052](0052-project-scoped-connections.md) (the GitHub App connect form no longer takes a webhook secret)
- Relates to: [0013](0013-webhook-and-polling-intake.md), [0036](0036-rbac-permissions-roles-scope.md)

## Context

Identity (a GitHub App or token) and the trigger (Webhook or Polling) were tangled. The GitHub App connect form asked for webhook data and saved a random secret nobody saw when it was left empty. Agent Desk registered hooks at the provider when a side saved Webhook, and a failed registration left a side saved as Webhook with no selector to leave it.

## Decision

- **Connect holds identity and credentials only.** No connect form has a webhook secret field. The GitHub manifest drops its `webhookSecret` field and the host no longer writes a random secret at connect time. A reconnect keeps an existing secret.
- **Webhooks are set up by hand, for every provider.** A new **Configure webhook** dialog (menu item on a connected connection, shown only to holders of `connection:create`) shows the read-only Webhook URL and provider values (from the plugin manifest field `webhookSetup`, so generic code holds no provider names) and an editable secret with Generate and Copy. Trello signs with the deployment API secret, so its dialog has no secret field and shows the API steps with placeholders for key and token.
- **Agent Desk creates and checks no webhook at any provider.** Registration, the "Register again" action and the delivery and registration status (`RegistrationDto`, `WebhookDelivery`, `WebhookRegistrationStatus`, `webhook-registration.ts`) are retired. Saving Webhook on a side makes no provider call; the next real delivery starts a run.
- **"Ready" means configured.** A connection is webhook-ready when a configuration was saved in the dialog (`connections.webhook_configured_at`, migration 0069) or, for a connection that predates this change, a registered `webhook_targets` row existed or its project already received a webhook delivery from the same provider on that side (backfilled; an old delivery with no side counts for the board only). A secret saved at connect time and never seen does not count. A connection is `available` for Webhook when its manifest declares `webhookSetup` and the deployment is ready (`deploymentReady`). Existing GitHub App connections that never received a delivery start not ready; an admin saves the dialog once.
- **Mode switch.** The Repository and Board sections always show the Webhook / Polling switcher. Webhook is enabled only when the connection is ready. Switching a side to Webhook on a not-ready connection returns 400 `webhook_not_configured`; leaving Webhook is always allowed. A side already saved as Webhook on a not-ready connection keeps delivering: intake does not read the ready flag.
- **Routes.** `GET` and `PUT /projects/:projectId/connections/:connectionId/webhook-configuration`, both needing `connection:create` at project level (403 before any id lookup, 404 for another org or project). No permission or role changes. The secret goes to the SecretStore, then the flag is set; the response, logs and audit entries never carry it. Disconnect removes the configuration; reconnect keeps it.
- **Plugin SDK 2.2.0** adds `ProviderManifest.webhookSetup`. `registerWebhookTarget` and `registerWebhook` stay in the type, deprecated and never called by the host, so third-party plugins still load.
- **Worker.** The webhook-check workflow is not started any more (boot, reconcile, reconnect). Its workflow type and activities stay registered as a no-op for one release, because deleting them outright is replay-unsafe; they are removed in the next release. The `webhook_targets` table and `connections.webhook_reason` stay unused until a later migration drops them.

## Consequences

- Every webhook is created by the user at the provider. Hooks the old code registered keep working and show as ready; they are not removed.
- Runbooks tell the user to open Configure webhook and copy the values to the provider.
- The contract change is breaking for the connection and side DTOs (`delivery` and `registration` dropped, `webhookReady` added); the web app is the only in-repo consumer.
- A GitHub App connection made before this change that has not yet received a delivery is shown as not ready until an admin saves the dialog, even though its Webhook sides keep delivering; one that already received a delivery is backfilled as ready.
- Sensitive paths: webhooks, secrets and tokens, migration 0069, RLS and `withOrg`. The change gets `review:sensitive` and a high-effort security review.
