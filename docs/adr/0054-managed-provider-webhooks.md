# 0054. Managed provider webhooks and per-connection Trello credentials

- Status: Accepted
- Date: 2026-12-12
- Source: [Trello connect flow design](../superpowers/specs/2026-12-12-trello-connect-flow-design.md); [plan](../superpowers/plans/2026-12-12-trello-connect-flow.md); issue #469
- Amends: [0051](0051-provider-user-mapping-replaces-account-linking.md) (`TRELLO_API_KEY` and `TRELLO_API_SECRET` are removed: no deployment key), [0053](0053-manual-webhook-configuration.md) (BR-1: no webhook secret on a connect form)
- Exception to: [0050](0050-trigger-mode-per-side-and-on-demand-webhooks.md), [0053](0053-manual-webhook-configuration.md) (Agent Desk never creates or removes webhooks)
- Relates to: [0036](0036-rbac-permissions-roles-scope.md), [0045](0045-provider-plugin-sdk-and-independent-plugin-packages.md), [0052](0052-project-scoped-connections.md)

## Context

A Trello admin could not tell where the API key, token and secret come from, and a refused connect did not name the value Trello refused. Trello signed deliveries with a deployment-wide secret, so every project shared one Trello app, and the webhook had to be created by hand with API calls.

## Decision

- **Per-connection credentials.** A Trello connection holds its own API key, API token and API secret in the SecretStore. The deployment variables `TRELLO_API_KEY` and `TRELLO_API_SECRET` are removed. `completeConnect` returns the secret as `webhookSecret` and `{apiKey, token}` as the credential. A connection with no key of its own shows Needs reconnect. No migration: there was no Trello usage.
- **Connecting creates no webhook.** Create and remove happen only from the Configure webhook dialog, by a holder of project-level `connection:create`. This is an exception to ADR-0050 and ADR-0053, and only for a provider whose manifest declares `webhookSetup.managed`; GitHub stays manual. Create never switches the mode; Remove, a board change and a token change set Polling.
- **Routes.** `POST /api/projects/:projectId/webhooks` and `DELETE /api/projects/:projectId/webhooks/:webhookId`, both `connection:create` at project level (403 before any id lookup, 404 for another org or project). `GET .../webhook-configuration` asks the provider live and reconciles `connections.webhook_configured_at`; `PUT` answers 409 for a managed provider. Disconnect removes the webhooks best effort; a failure is logged by id and the disconnect stands. Reconnect with a new key or token removes the old webhooks first and sets Polling.
- **Plugin SDK 2.3.0.** `ProviderRuntime.webhookAdmin` (`list`, `create`, `remove`), `webhookSetup.managed`, `ConnectField.help` and `link`, form method `origin` and `messages.refused`, reason `webhook_unreachable`. The webhook secret may be any non-empty value.
- **Refused value.** A token equal to the secret is refused as the token with no call. A 401 on `/members/me` triggers a key-only probe: 2xx means the token, 401 means the key, anything else the generic refusal. The probe is not verified against live Trello.
- **Bot account.** The runbook recommends connecting with a dedicated Trello bot account, because comments are posted as the token's owner.

## Web stays provider-agnostic

`apps/web` names no provider. Provider texts, links, the allowed origin and the managed-webhook body are plugin manifest data, carried by `ProviderDto` and `WebhookConfigurationDto`. The web branches on that data only, and a guard test fails on a provider name in the connection and webhook UI source.

## Consequences

- Each project can use its own Trello app. A wrong secret cannot be checked with Trello: deliveries answer 401 and the fix is Reconnect.
- Webhooks are created and deleted at Trello by Agent Desk for managed providers; deleting a project leaves its webhook at Trello.
- Sensitive paths: webhooks, secrets and tokens, `withOrg` project routes. The change gets `review:sensitive` and a high-effort security review.
