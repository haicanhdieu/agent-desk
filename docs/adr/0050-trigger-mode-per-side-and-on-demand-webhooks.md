# 0050. Trigger mode per side, exclusive, Polling by default; webhooks registered on demand per target

- Status: Accepted
- Date: 2026-12-08
- Exception in [0054](0054-managed-provider-webhooks.md) (a provider with a managed webhook has Agent Desk create and remove it, from the Configure webhook dialog only)
- Amended by [0053](0053-manual-webhook-configuration.md) (webhooks are no longer registered on demand; a person configures them by hand)
- Source: [Trigger mode per side design](../superpowers/specs/2026-12-07-trigger-mode-per-side-design.md) (Lifecycle, compatibility and side effects); [plan](../superpowers/plans/2026-12-08-trigger-mode-per-side.md); issue #434
- Amends: [0013](0013-webhook-and-polling-intake.md), [0045](0045-provider-plugin-sdk-and-independent-plugin-packages.md)
- Supersedes: the Webhook default and single mode of 0013; BR-10 of the [multi-provider projects design](../superpowers/specs/2026-12-04-multi-provider-projects-design.md) (modes from the board manifest only)

## Context

A project had one intake mode (Webhook by default) and one interval for both its repository and its board. Connecting an account registered hooks on every eligible repository or board, capped at 20 for GitLab and Trello. That is a provider call per target nobody asked for, it hides which targets really receive webhooks, and the repository side and the board side may come from different providers with different abilities.

## Decision

- Each side of a project (repository and board) has its own trigger mode, `Webhook` or `Polling`, and its own check interval. The modes are exclusive per side: a Polling side starts no run from a live hook.
- New projects default to Polling on both sides.
- Webhooks are registered on demand, per target (one repository or one board), when a project side saves Webhook, on reconnect, and in a one-time re-check at deploy. Connecting an account adds no hooks.
- There is no cap on the number of hooks. A hook that already exists is never duplicated.
- The result of each registration (status, reason, time) is recorded per connection and path. Reasons are generic (no permission, deployment key missing, secret missing, deployment not ready), never provider text.
- Agent Desk never removes hooks; they go only when someone deletes them at the provider.
- The plugin SDK moves to 1.1: registration is one target per call, and the manifest carries tips. The deprecated connect-time `registerWebhook` stays only as a host fallback for third-party plugins.

## Consequences

- Existing projects copy their single mode and interval to both sides. At deploy every side already on Webhook is re-checked once; until done it shows "checking webhooks".
- Behaviour change: Polling projects no longer start runs from a live hook. Hooks left on the provider from earlier connects stay and deliver only ignored events on Polling sides.
- Behaviour change: connecting no longer adds hooks.
- Behaviour change: new projects default to Polling.
- Mode and interval changes are audited per side; hook results are not audited.
- Runbooks no longer tell people to use Polling because of a 20-hook cap.
