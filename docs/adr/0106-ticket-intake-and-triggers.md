# 0106. Ticket intake and triggers

- Status: Accepted
- Last verified: 2026-12-18 against c6343540
- Replaces: ADR-0013, ADR-0033, ADR-0034, ADR-0039, ADR-0042, ADR-0050, ADR-0053, ADR-0054 (webhook side)

## Scope

How a ticket or change-request comment becomes a run, or an answer to a waiting run. Covers webhook and polling intake, dedupe, trigger modes, webhook setup, spawners (command and schedule triggers, Run now), who may trigger, `/reply`, what a run freezes at intake, and live PR state. Plugin parts, connections and provider-user mappings are in [0105](0105-provider-plugins-and-connections.md). The run after it is queued is in [0108](0108-run-lifecycle.md).

## Decision

**Intake**

- Webhook and polling MUST feed the one `processTicketEvent`, so routing, authorization, guards and dedupe do not depend on the channel. `packages/core/src/intake/process-ticket-event.ts`
- The real webhook route is `POST /webhooks/:provider/:orgId/:connectionId`. It is public, with no session. `apps/api/src/intake/webhooks.controller.ts`
  - Before the signature check, it reads only the SecretStore (webhook secret and credential), never Postgres. A plugin then compares in constant time.
  - A missing secret or a bad signature answers 401. A plugin that declares `usesSecret: false` is instead given a null secret when none is stored.
  - GitLab verifies a signing token, not `X-Gitlab-Token`: the secret is the `whsec_<base64>` token GitLab generates (GitLab 19.1 or later), and the signature `v1,<base64>` is HMAC-SHA256 over `{webhook-id}.{webhook-timestamp}.{raw body}`, compared in constant time. A timestamp more than 300 s from now, either way, is refused. `plugins/gitlab-scm/src/webhook.ts`
  - After verifying, it loads the connection. An unknown connection or a provider mismatch answers 404. The event's `externalId` MUST equal the connection's (otherwise 401).
  - The event is routed only to the connection's owner project in that org.
- `POST /webhooks/:provider` (the deployment-wide route) is legacy and for development only: it and its `HEAD` answer 404 unless dev routes are enabled (a fake plugin in `PROVIDER_PLUGINS` and `NODE_ENV` not production). It verifies with a null secret, which only the fake plugin accepts (with `FAKE_WEBHOOK_SECRET`). New plugins MUST reject a null secret; real deliveries use only the per-connection route. `plugins/fake-scm/src/webhook.ts`
- `HEAD` on the per-connection route answers 200 for any installed provider with a webhook part, and reads nothing. Trello probes the callback this way. `apps/api/src/intake/webhooks.controller.ts`
- `resolve_project(provider, external_id, path, side)` is a `SECURITY DEFINER` function. It returns only projects whose connection on that side is owned by the project. `packages/db/migrations/0066_resolve_project_owner_guard.sql`
- Board-to-code fallback: a board-side event with `ticketKind: 'pr'` that matches no project is retried on the code side. This happens because GitHub reports PR comments on the board side. `packages/core/src/intake/process-ticket-event.ts`
- Each matched project is handled in its own `withOrg` transaction. A failure in one does not stop the others. The first error is rethrown afterwards, so the sender retries. The reply is the first `run_created` (202), else the first project's outcome. A suspended org answers `ignored`. `packages/core/src/intake/process-ticket-event.ts`, `apps/api/src/intake/webhooks.controller.ts`
- Before a project can take an event, it needs a code connection, and a board event needs a board. Next, if either connection of the side needs a reconnect or has lost its plugin, the event is `ignored_connection`. In a mixed project, an issue from the code host is `ignored_target`. `packages/core/src/intake/process-ticket-event.ts`
- Before the routing transaction, the ticket is prefetched with a 5 s timeout, but only for an event that looks runnable. A human trigger resolves its owner first, so an untrusted commenter never makes the desk call the provider. `packages/core/src/intake/process-ticket-event.ts`

**Dedupe**

- `inbound_events` is unique on (org, provider, delivery id, project). For deliveries with no org, a partial unique key on (provider, delivery id) applies. `packages/db/src/schema/app.ts`
- A GitLab delivery id is the signed `webhook-id`, stable across retries, not an unsigned header. `plugins/gitlab-scm/src/webhook.ts`
- `runs` is unique on (project, trigger_comment_id), so a comment seen by both channels starts at most one run. `packages/db/src/schema/app.ts`
- A per-comment advisory lock (`projectId:commentId`) serialises deliveries of the same comment. `packages/core/src/intake/process-ticket-event.ts`
- A queued run that has no workflow is started by the outbox sweep after 30 s. `packages/core/src/intake/sweep.ts`

**Trigger mode**

- Each side (board, code) has its own mode, `webhook` or `polling`, and its own interval (300, 600, 900 or 1800 s). The modes are exclusive. A webhook delivery to a Polling side is recorded as `ignored_side_polling`. `packages/contracts/src/enums.ts`, `packages/core/src/intake/process-ticket-event.ts`
- Defaults: both sides start Polling. Create uses 600 s for both sides. Clearing the board resets it to Polling at 300 s, and clearing the code side resets it to Polling at 600 s. `apps/api/src/projects/projects.service.ts`
- When one connection serves both sides, both sides MUST have the same mode and interval (400 otherwise). A DB check enforces the equal mode. Such a project is polled once, as the board. `apps/api/src/projects/projects.service.ts`, `packages/db/src/schema/app.ts`
- Polling is one Temporal Schedule per project, `poll-{projectId}`. It runs at the smallest polling interval with overlap `SKIP`, and polls only the sides that are due. `apps/api/src/projects/project-schedules.ts`
- A Jira poll re-reads the last 5 minutes before the stored `since` (Jira's `updated` filter has minute precision and search lags), follows `nextPageToken` for up to 10 pages of 50 issues, and reads the newest 100 comments of an issue whose search result was cut. Past the page cap, the cursor stays at the last issue read in full and is marked (`etag` `page-cap`); the next poll then searches from exactly the cursor, so a burst of more than 500 updates inside the overlap still moves on, but it still keeps comments created in the last 5 minutes before the cursor, so a comment on an issue past the cap is kept when it was created within 5 minutes before the cursor. An older comment on such an issue is missed if the issue was edited again later. A failure on any page, a rate limit included, rejects the whole poll and the cursor does not move. A comment seen twice is delivered once: its delivery id is `poll-<commentId>` and `runs` is unique on (project, trigger comment). `plugins/jira-tracker/src/board.ts`
- A poll uses the stored `since`/ETag cursor. A rate limit pauses until the reset time (for Jira the plugin's `retryAfter`: the `Retry-After` wait plus jitter), a revoked token pauses the side with a visible reason, and other errors back off. A board paused for a revoked token does not stop the code side. `apps/worker/src/activities/poll.activity.ts`

**Webhook readiness**

- A connection is webhook-ready when the plugin takes webhooks, declares `webhookSetup`, and passes `deploymentReady`, and `connections.webhook_configured_at` is set. `packages/core/src/providers/trigger-modes.ts`
- Switching a side to Webhook on a connection that is not ready answers 400 `webhook_not_configured`. Leaving Webhook is always allowed. Intake never reads the ready flag. `apps/api/src/projects/projects.service.ts`
- Manual setup is for every provider without `webhookSetup.managed` (GitHub, GitLab, Jira, the fake code provider). `GET`/`PUT .../connections/:connectionId/webhook-configuration` (project `connection:create`) shows the URL and values and stores the secret, and the reply never includes the secret. For a provider-issued secret (GitLab) the dialog asks the person to paste the token the provider generated, with no Generate button. Saving Webhook makes no provider call. For Jira the dialog shows the Webhook URL, the event to select (Comment created), an optional `project = <KEY>` JQL filter and the secret (typed or generated); Jira signs each delivery with `X-Hub-Signature: sha256=<hex>`, an HMAC-SHA256 of the raw body that is compared in constant time before anything else. Jira is manual by decision: a webhook made through Jira's admin settings needs the Administer Jira permission, and Agent Desk creates none, so a project admin sets it up by hand. Agent Desk cannot see the hook in Jira, so a hook deleted there is not noticed. A reconnect keeps the secret, the ready flag and the mode. `plugins/jira-tracker/src/webhook.ts`, `plugins/jira-tracker/src/manifest.ts`, `apps/api/src/connections/connections.service.ts`
- Managed setup is only for providers with `webhookSetup.managed` (Trello, the fake board). Agent Desk creates and removes the hook through `webhookAdmin` with `POST /api/projects/:projectId/webhooks` and `DELETE .../webhooks/:webhookId` (project `connection:create`). `PUT webhook-configuration` answers 409 for these providers. Removing the hook, changing the board or changing the key or token sets the board to Polling. Connecting creates no webhook, and creating a webhook never switches the mode. A reconnect with a new key or token removes the old webhooks first. `apps/api/src/connections/connections.service.ts`, `apps/api/src/connections/managed-webhooks.service.ts`, `apps/api/src/connections/connections.controller.ts`

**Spawners**

- A spawner (a `rules` row; the permissions stay `rule:*`) starts runs one of two ways, its `trigger_type`: `command` (a ticket comment, as the rest of this ADR describes) or `schedule` (a cron and an IANA time zone). `trigger_type` and `trigger_config` (jsonb) hold the trigger; a command's config is `{ command, target, labelFilter }`, a schedule's is `{ cron, timeZone }`, and a database check enforces each shape. `packages/contracts/src/schemas/rules.ts`, `packages/db/migrations/0079_rule_triggers.sql`
- A spawner has a name, unique per project ignoring case. A command spawner saved with no name is named by its command; a schedule spawner needs a name (422). A command is unique per project among command spawners. `apps/api/src/rules/rules.service.ts`, `packages/db/migrations/0079_rule_triggers.sql`
- A schedule is a 5-field cron whose runs are at least 15 minutes apart (the shortest gap, wrap at the hour included), with a time zone that exists; anything else is 422 on the `cron` or `timeZone` field. `packages/contracts/src/schedule.ts`
- Every spawner has an owner, the person who last saved it (create, edit or toggle). A schedule runs as its owner. `apps/api/src/rules/rules.service.ts`
- An On schedule spawner has one Temporal Schedule, `spawn-{spawnerId}`, with overlap `SKIP` and a one-minute catch-up window (a tick missed during an outage is dropped, not fired late), that starts `SpawnerFireWorkflow` on each tick. Off, a type switch to command and delete remove the schedule; it is never paused. The sync runs after the save commits and is best effort: a Temporal failure is logged and does not fail the save. `apps/api/src/rules/spawner-schedules.ts`, `packages/core/src/temporal-names.ts`
- The workflow passes the tick's nominal time (`TemporalScheduledStartTime`, the same on every retry) to `fireSpawner`, which calls `processSpawnerFiring`. In one transaction holding the spawner's row lock it decides: gone, not a schedule, or Off gives `skipped` (an Off spawner is never caught up); paused gives `paused`; the same fire time already has a run gives `duplicate`; a run of the spawner that is not final gives `skipped` (`active_run`, the next tick is the following time); else it inserts the run. `apps/worker/src/workflows/spawner.workflow.ts`, `packages/core/src/intake/process-spawner-firing.ts`
- Dedupe is `runs` unique on (rule, `trigger_config.scheduledFor`) where the run's trigger is a schedule. `packages/db/migrations/0079_rule_triggers.sql`
- Paused is derived, never stored: the org is suspended, the project's code connection needs a reconnect or lost its plugin, or (schedule only) the owner is missing or no longer holds `run:create` on the project. It applies to both kinds: a command spawner's comment gets `ignored_org_suspended` or `ignored_connection` through the existing intake. A save always makes the saver the owner, so a save by someone who holds `run:create` clears the owner reason. `packages/core/src/intake/process-spawner-firing.ts`, `apps/api/src/rules/rules.service.ts`
- A schedule run has no ticket: `ticket_ref` and `ticket_kind` are null (a DB check allows that only for `trigger_source` `schedule` or `manual`), it checks out the project's default branch, and its prompt is the spawner's skill line or custom text followed by the built-in schedule template, snapshotted on the run. It posts no comment on any ticket. `packages/core/src/intake/process-spawner-firing.ts`, `packages/core/src/router/prompt.ts`, `packages/contracts/src/schemas/prompt-templates.ts`
- The run freezes the spawner's name (`rule_name`), its trigger (`trigger_type`, `trigger_config`) and `triggered_by` (the owner's or presser's display name), so a rename or an edit never changes past runs. A command run freezes `{ command, args }` in the same column. `packages/core/src/intake/process-spawner-firing.ts`, `packages/core/src/intake/process-ticket-event.ts`
- Run now, `POST /api/rules/:ruleId/runs` (`rule:update` on the spawner's project, so an admin or owner; a member or viewer has no spawner permission at all), fires a schedule spawner at once whether On or Off, through the same `processSpawnerFiring` and lock. The run is the presser's: `trigger_source` `manual`, owner and `triggered_by` the presser; a presser without `run:create` gets the Paused answer for `owner_cannot_run`. A command spawner is 422; a Paused one is 409 with the reason; one with a run that is not final is 409 "A run from this spawner is still going."; an unknown or other-tenant id is 404. `apps/api/src/rules/rules.service.ts`, `packages/contracts/src/route-access.ts`
- Deleting a spawner keeps its past runs (the `rule_id` is nulled, the frozen name stays). Deleting an agent a spawner names is refused (409) naming the spawners ([0111](0111-agents-models-prompts-usage.md)).

**Who may trigger**

- The router order is: parse the command, then check the author, then resolve the owner, then match the command spawner, then guards (labels, max runs, active run). `packages/core/src/router/route-event.ts`
- An author passes if it is the desk's own account or if `authorTrusted` is true. The desk's own account is what a plugin reports in `TicketEvent.authorIsDesk`, decided on the stable account id of the connection's account (Jira account id, Trello member id, GitLab user id; for a GitLab project or group token, whose connection is `project:<id>` or `group:<id>`, the token user's id saved in the connection's `config.userId` at connect, so a connection saved without it recognises no author as the desk until it is reconnected); a `false` answer is final, an unknown connection account is never the desk, and the author text is never compared. Only a provider that sets nothing is matched by login against `BOT_NAME`. `packages/core/src/router/desk-author.ts`
- GitHub trusts an `author_association` of `OWNER`, `MEMBER` or `COLLABORATOR`. GitLab checks for the Developer role. Jira and Trello trust every commenter. A new plugin MUST report a unique, unchangeable author login for bot matching. `packages/core/src/router/route-event.ts`, `plugins/github-scm/src/webhook.ts`
- If a GitLab connection's account is a real person and the board shares the project's code connection (only GitHub and GitLab can; Jira and Trello are not code hosts, so their board always has its own connection), all of that person's comments count as the desk's own; use a dedicated bot account. On a board with a connection of its own, intake turns a plugin's `authorIsDesk: true` into false before routing (the connected account is a person's, and the run pod holds that connection's board credential, so a comment by that account cannot be told from the pod's), so that account's `/command` and `/reply` take the person path (provider-user mapping, `run:create` or `run:update`). The default ticket prompt tells the agent never to start a comment with `/`, so the pod's own comments carry no command. `personalBoardEvent` in `packages/core/src/intake/process-ticket-event.ts`. GitLab reads a token as a project or group token from its user named `project_<id>_bot…` or `group_<id>_bot…`; a service account renamed to that pattern would be taken as that project's token. `plugins/jira-tracker/src/directory.ts`, `plugins/trello-tracker/src/webhook.ts`, `plugins/gitlab-scm/src/directory.ts`
- For a human, the owner is the provider-user mapping of (the side's connection, `authorId`). If there is no `authorId` or no mapping, the outcome is `ignored_owner_unlinked`. `packages/core/src/access/run-owner.ts`
- For a bot comment, the owner comes from the origin run, found in this order. `packages/core/src/access/run-owner.ts`
  1. The latest-started, owned issue run on the PR's linked issues (finished or not).
  2. Else the single run on the ticket that was live when the comment was made.
  3. Else the single run in the project that was live when the comment was made.
  4. If none of these gives one origin, the outcome is `ignored_owner_unlinked`, and one fixed-text notice is posted on the ticket.
- The owner MUST hold `run:create` on the project, otherwise the outcome is `ignored_owner_not_permitted`. Every failure is an ignored outcome (fail closed). `packages/core/src/access/run-owner.ts`

**Reply**

- `reply` is a reserved spawner command. A comment whose first line starts with `/reply` is routed before spawners. `packages/contracts/src/schemas/rules.ts`, `packages/core/src/router/parse-reply.ts`
- The reply order is: not the bot, not empty, trusted author, mapped user, then exactly one waiting run on this project, ticket and side. Waiting means idle, or paused with an unexpired session, with the question started before the comment. Last, `run:update` (`own`/`any`) against the run owner. `packages/core/src/intake/route-reply.ts`
- After commit, intake sends the Temporal update `replyRun` with update id `reply-<commentId>`. The reply text is never stored in Postgres. `packages/core/src/intake/deliver-reply.ts`

**Frozen at intake**

- The run row freezes these values: agent and agent name, model, effort, spawner and its name, trigger, command, skill, spawner prompt, platform prompt template, ticket title, URL, labels and kind, PR linked issue refs (normalised, at most 10), checkout ref, args, owner and origin run. `packages/core/src/intake/process-ticket-event.ts`

**PR state**

- `GET /api/projects/:projectId/tickets/pr-states` (`run:read`) reads states live through the project's **code** plugin's `changeRequestStates`. It is never stored. `apps/api/src/tickets/tickets.service.ts`
- Only refs this project knows from runs or ignored events are looked up. The cache is per project and ref, keeps entries 60 s, holds at most 10,000 entries, and has a 5 s timeout. A failure leaves refs out and is not cached. `apps/api/src/tickets/pr-state-cache.ts`
- The run list groups PRs under a lead issue, which is the first issue (natural order) with runs among a PR's newest links. `apps/api/src/runs/linked-tickets.ts`

## Why

One pipeline for both channels keeps behaviour the same whether a deployment has a public URL or not. Exclusive per-side modes make it plain which path starts runs. Per-connection routes and secrets let a delivery prove one connection, so a real delivery does not fan out across tenants.

- Rejected: Webhook projects also polling as a safety net (not needed; dedupe would allow it later).
- Rejected: storing PR state (it goes stale without events).

## Consequences and known gaps

- A Stop or Finish accepted at the same moment as a reply wins. The reply is dropped, though intake has already recorded `reply_delivered`.
- Leftovers: the `webhook_targets` table and `connections.webhook_reason` are unused. `WebhookCheckWorkflow` is still registered for replay, and its activities do nothing. Hooks made by older code stay at the provider. Deleting a project leaves its managed webhook at Trello. `apps/worker/src/workflows/webhook-check.workflow.ts`, `apps/worker/src/activities/webhook-check.activity.ts`
- A comment on a separate board by the connected account is taken as the mapped person, not the origin-run owner. The run pod holds that board connection's credential ([0107](0107-run-sandbox-and-secrets.md)), so it can post as that account. The pod's comments are kept from re-triggering runs only by the prompt rule that a comment never starts with `/` (a custom prompt template can drop it). The mapping, the permission, the run limits and the per-rule active-run guard still apply. `apps/worker/src/activities/run.activities.impl.ts`, `packages/contracts/src/schemas/prompt-templates.ts`
- A schedule spawner's Temporal schedule is synced after the row is saved. If the sync fails, the error is only logged: the row stays On with no schedule, so it never fires until someone saves it again. If deleting the schedule fails, the orphan schedule keeps firing and each firing ends as `gone`. There is no `scheduleSynced` flag and no periodic re-sync. `apps/api/src/rules/spawner-schedules.ts`, `apps/api/src/rules/rules.service.ts`
- A webhook-ready flag was backfilled for older connections (migration 0069). A connection that predates it and never got a delivery shows not ready until someone saves the dialog.

## Related

- [0102](0102-tenancy-and-data-access.md), [0104](0104-access-control-rbac.md), [0105](0105-provider-plugins-and-connections.md), [0107](0107-run-sandbox-and-secrets.md), [0108](0108-run-lifecycle.md), [0110](0110-live-view-terminal-sse-transcript.md)
- Issues #202, #242, #278, #434, #465, #469; PRs #209, #210
