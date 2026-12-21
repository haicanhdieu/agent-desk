<!-- dev-plan: kind=spec id=trigger-chain-ledger rev=2 hash=3e9dddfa27ef source=issue#610 -->
# Trigger chain ledger design

Status: draft. Sensitive paths: run Job/runner (managed after-tool hooks on every tool in the Claude, Codex and OpenCode runners, new `images/runner/agents/comment-claims.mjs`, new pod env `AGENTDESK_COMMENT_ID_SHAPES` in the job spec), auth/access control (intake bot-owner resolution replaced by the claim rule, new route `POST /api/projects/:projectId/pending-triggers/:pendingTriggerId/runs` with a `routeAccess` entry, access tests that pin the clock and linked-issue rules replaced), RLS/`withOrg` (new org-scope tables `run_comment_claims` and `pending_triggers` under `orgPolicy()`, new SECURITY DEFINER function `waiting_pending_triggers()`), migrations (`0085_comment_claims_pending_triggers.sql`). Webhooks (route and signature check), secrets/tokens and the terminal are not touched.
Source: issue #610

## Summary

When a run's bot account posts a command comment, Agent Desk today guesses which run posted it by the clock, and refuses the command when two runs are live (incident #595: run 348's `/dev-build` on #602 was refused while runs 347 and 348 were both live, though all four runs had the same owner).
After this change the run's managed after-tool hook reports the ids of comments the run posted, the worker stores them as claims, and intake gives a bot command's run to the owner of the one run that claimed that comment, with `origin_run_id` = that run. No time is ever used to pick the owner.
A bot command that cannot be tied to exactly one run is refused with the existing notice, and a project member with `run:create` can start it as themselves through a new API route. No UI changes.

## Business rules

Confirmed by the human at planning time.

### Goal

A chain of bot-posted commands keeps the first person as owner of every run and records the exact previous run, even when many runs are live at once; a hop that cannot be tied to exactly one run is refused and a member can start it as themselves.

Success: the #595 incident replays with run 348's `/dev-build` on #602 starting a run owned by the same person, origin run 348.

### Actors

| Actor | May do |
| ----- | ------ |
| Person (mapped provider user) who posts the first command | Starts a run as today: owner from the provider-user mapping, `run:create` required (ADR 0106 "Who may trigger", unchanged). |
| Run pod (the desk's bot account) posting a command comment | Its next run is owned by the owner of the one run that claimed that comment. |
| Member with `run:create` on the project (roles owner, admin, member; viewer cannot) | Adopts a refused bot command ("Start as me"), API only (ADR 0104 role table). |
| Anyone with `project:read` on the project (viewer included) | Sees the refused command in the project's Ignored list (`projects.ignored: project('project:read')` in `packages/contracts/src/route-access.ts`). |
| SCM (GitHub, GitLab) | Delivers the comment by webhook or poll, unchanged. |

### Rules

Surface: API (no UI in scope), plus the ticket comment the desk posts; the SCM comment is the input. The API is the outermost surface the change reaches because the human ruled out UI work.

| Id    | Category       | Rule |
| ----- | -------------- | ---- |
| BR-1  | happy path     | When a run owned by P posts a command comment through a tool whose result shows the new comment id, and other runs are live in the project, the desk starts the next run → the run API shows owner P. |
| BR-2  | happy path     | When the chain repeats (run 2 posts, run 3 starts) → every run in the chain shows owner P. |
| BR-3  | permission     | When the claiming run's owner no longer holds `run:create` on the project → no run starts and no notice is posted; the event shows in the Ignored list as not permitted. |
| BR-4  | timing         | When the comment's webhook arrives before the posting run's claim and the claim arrives within the wait → the run starts owned by the claiming run's owner. |
| BR-5  | error          | When no run claimed the comment by the end of the wait → no run starts, the ticket gets the existing notice once, and the Ignored list shows it. |
| BR-6  | error          | When two runs claimed the same comment id (or the one claiming run has no owner) → no run starts at once (no hold), the notice is posted once, and the Ignored list shows it with a `pendingTriggerId` (adoptable). |
| BR-7  | edge           | When the posting run's tool result shows no comment id (or the run only read or listed comments) → that comment is not claimed (refused as BR-5 when it is a command). |
| BR-8  | edge           | When the claiming run has finished before the comment arrives → the run still starts owned by its owner. |
| BR-9  | tenancy        | When a run of another project or org claims the comment id → it does not count (refused as BR-5). |
| BR-10 | dedupe         | When the same comment arrives by webhook and poll → at most one run. |
| BR-11 | happy path     | When a member with `run:create` adopts a refused bot command by its `pendingTriggerId` → a run starts with the stored command and args, owned by the member, no origin run, marked adopted, and the event leaves the Ignored list. |
| BR-12 | permission     | When a viewer (no `run:create`) adopts → 403, no run. |
| BR-13 | tenancy        | When the event belongs to another org, another project, or a project outside the caller's scope → 404. |
| BR-14 | state          | When the event was already adopted or already started a run → 409, no second run; two concurrent presses give one run. |
| BR-15 | state          | When the event is not an adoptable refusal (a not-permitted refusal, a human comment's refusal, another outcome, or an event from before the change) → 409, no run (where it has no pending trigger id at all, BR-18 gives the client nothing to adopt). |
| BR-16 | guards         | When at adopt time the spawner is gone or off, max runs are reached, the same spawner has an active run on the ticket, or the connection needs a reconnect → 409 with the reason, no run; it stays adoptable. A suspended org is not a 409: suspended org → 403 by the guard, no lookup, no run. |
| BR-17 | unchanged      | When a person comments a command → owner from the provider-user mapping, unchanged. |
| BR-18 | discoverability| When a bot command is refused as unlinked, after the hold or at once (two or more claiming runs, ownerless claiming run) → its Ignored list row carries a `pendingTriggerId` and adopting it starts a run; every other Ignored row (not permitted, human comment, pre-change, or a trigger since started or adopted) carries null. |
| BR-19 | timing         | While a command is held (no claim yet, wait not over) → it is not in the Ignored list, no notice is posted, and adopting it answers 409. |
| BR-20 | retry          | When a bot command refused as unlinked is delivered again (webhook retry or poll), or a run's claim for it arrives after the hold (late claim), and by then exactly one run with a permitted owner claimed it → the run starts owned by that run's owner, the Ignored row no longer carries a `pendingTriggerId`, adopting answers 409, and the ticket has had one notice in total; when it still has no single claim, or it was refused as not permitted → nothing changes and no second notice is posted. A redelivery never adds a second Ignored row for the comment. |
| BR-21 | edge           | When one run claimed the command and a different person's run was live in the project at the comment's time → the run starts owned by the claiming run's owner. |
| BR-22 | edge           | When a bot command is posted on a PR linked to an issue whose run is live and no run claimed it → no run starts, and after the hold the notice is posted once and the Ignored list shows it (adoptable). |
| BR-23 | edge           | When exactly one run is live on the ticket (or in the project) and no run claimed the bot command → no run starts, and after the hold the notice is posted once and the Ignored list shows it (adoptable). |
| BR-24 | timing         | When a held command, before the wait ends, gets a claim from a second run (or its only claiming run turns out ownerless) → no run starts, the notice is posted once and the Ignored list shows it adoptable; when instead its only claiming run's owner lacks `run:create` → no run starts, no notice, and the Ignored list shows it as not permitted with no `pendingTriggerId`. |
| BR-25 | permission     | When a run whose owner lacks `run:create` claims a command after it was refused as unlinked → no run starts, no second notice, the Ignored row keeps its `pendingTriggerId`, and a member with `run:create` who adopts it gets a run started as themselves. |

### Not observable

- The claim rows and the hook protocol line `agentdesk: posted <base64>`: no user sees them; their effect is BR-1 and BR-7.
- The hold mechanism (`pending_triggers.hold_until` and the 30 s sweep): its effect is BR-4, BR-5 and BR-19.
- The origin run id and the trigger kind: not on RunDto (answers.md T2); proved by DB integration tests on `owner_user_id`, `origin_run_id`, `trigger_source` and the pending trigger status.

### States

Inbound event outcome:

- New outcome `pending_owner` while a bot command is held. It does not start with `ignored_`, so it is not in the Ignored list or the ignored count.
- `pending_owner` → `run_created` | `ignored_owner_unlinked` | `ignored_owner_not_permitted` | another existing guard outcome, when the command settles (resolve or sweep).
- `ignored_owner_unlinked` (bot) → `run_created` when a member adopts it, or when a redelivery or a late claim starts the run. The event then leaves the Ignored list and cannot be adopted twice.
- A redelivery's own new event → `duplicate_comment`, always.
- Forbidden: adoption of a human comment's refusal, or of any event that already started a run.

Pending trigger status:

- `waiting` → `started` (exactly one claiming run whose owner holds `run:create`).
- `waiting` → `refused` with reason `ignored_owner_unlinked` (hold over with no claim, two or more claiming runs, or an ownerless claiming run).
- `waiting` → `refused` with reason `ignored_owner_not_permitted` (one claiming run whose owner lacks `run:create`).
- `refused` `ignored_owner_unlinked` → `adopted` (a member adopts it).
- `refused` `ignored_owner_unlinked` → `started` (a redelivery finds exactly one permitted claim, or a claim arrives after the hold: late claim).
- Forbidden: any move out of `started` or `adopted`; `refused` `ignored_owner_not_permitted` → any other state; adoption from `waiting` or from `refused` `ignored_owner_not_permitted`.

One resolve rule for every caller (claim writer, redelivery, sweep): the desk re-reads the pending trigger and acts only when it is `waiting`, or `refused` as unlinked.

- Exactly one claiming run whose owner holds `run:create` → the run starts and the trigger becomes `started` (from either state).
- On a `waiting` trigger, the other outcomes are: two or more claiming runs, or an ownerless claiming run → `refused` `ignored_owner_unlinked`, notice posted once, adoptable; one claiming run whose owner lacks `run:create` → `refused` `ignored_owner_not_permitted`, no notice (BR-3); no claim → stays `waiting`.
- On a trigger refused as unlinked, anything else (no claim, two or more, ownerless, owner without `run:create`) → the trigger and its outcome stay as they are, no second notice, still adoptable.
- `started`, `adopted` and `refused` `ignored_owner_not_permitted` triggers are never resolved again.
- Only the sweep refuses for the hold running out, and only `waiting` triggers past `hold_until`; any resolve caller may still settle a `waiting` trigger as refused by the outcomes above.

When a redelivery or a late claim starts the run, the original refused or held event becomes `run_created` and is the run's inbound event; the redelivery's own new event finishes as `duplicate_comment`, so the Ignored list never shows a second row for the comment.

### Limits and validation

- Hook claim: ids only, never tool output (ADR 0110). An id is reported only when it is in the tool result, is not in the tool input, and is the only comment id in that result.
- A claim id must match the plugin's declared id shape (GitHub numeric comment id, never `node_id`; GitLab numeric note id, never the discussion id); a malformed id or line is dropped and claims nothing (untrusted pod output, AGENTS.md rules 6 and 11).
- Each id in the `posted` line is a string of 1 to 64 characters; the line is a base64 JSON list of strings, and anything else in it is dropped.
- Hold wait: fixed code constant `PENDING_TRIGGER_HOLD_SECONDS = 600` in core intake, no setting or env var (answers.md T1). It is measured on the DB clock by the existing 30 s sweep, so a refusal lands 600 to about 630 s after the command was held; a claim arriving earlier resolves it at once.
- Adopt request: `POST /api/projects/:projectId/pending-triggers/:pendingTriggerId/runs`, no body. The id comes from the Ignored list row (`pendingTriggerId`, null on rows that cannot be adopted). The command and args are the stored ones of the refused comment, never new text from the caller.
- Existing limits unchanged: max runs per ticket, active-run guard, labels, spawner match. Adoption goes through the same router guards at press time (ADR 0106 "one pipeline", fail closed).

### Edge cases

- Two runs live in the project (the incident): owner from the claim, run starts (BR-1).
- Webhook arrives before the claim: held; a claim stored during the wait starts the run; no claim by the end of the wait refuses it with the existing notice (BR-4, BR-5).
- Poll delivery: the claim is almost always stored first; the same hold rule applies to both channels (one pipeline for both channels, ADR 0106).
- Posting run already finished when the comment arrives: the claim still counts (BR-8).
- Tool result has no id (an MCP tool answering "comment added"): no claim, refused with the notice, adoptable (BR-7).
- A run only reading or listing comments claims nothing (id in the input, or several ids) (BR-7).
- The same comment id claimed by runs of two people, or a forged claim next to the real one: refused (BR-6).
- Claim from a run of another project or org: never counts (BR-9).
- Same comment delivered twice (webhook and poll, or retry): at most one run, by the runs unique key on project and trigger comment (BR-10).
- A later delivery (webhook retry, poll after webhook) of a comment that already has a pending trigger: no new hold and no new record (one per project and comment). The claims are checked again: exactly one claiming run with a permitted owner starts the run owned by that run's owner and the trigger becomes `started` (its Ignored row no longer carries a `pendingTriggerId` and adopting answers 409); otherwise the trigger and its outcome stay as they are (no second notice). Either way the redelivery's own new event finishes as `duplicate_comment`, so the Ignored list keeps exactly one row for the comment; when the run starts, the original event becomes `run_created` and is the run's inbound event. A trigger refused not permitted stays unchanged even with one claim (BR-20).
- A claim arrives after the hold refused the command as unlinked (late claim, for example the log follower reconnected late): exactly one claiming run with a permitted owner starts the run, the trigger becomes `started`, no further notice (one notice in total, from the refusal) (BR-20).
- A waiting command gets a second claim through the claim writer before the hold ends: refused unlinked at once, notice once, adoptable (BR-6, BR-24).
- A waiting command whose single claiming run's owner lacks `run:create`: refused not permitted, no notice, not adoptable (BR-3, BR-24).
- A late single claim on a command refused as unlinked, whose claiming run's owner lacks `run:create`: nothing changes, no notice, still adoptable; a member with `run:create` who adopts it gets a run (201) (BR-20, BR-25).
- Accepted limit: if the resolve for a late claim on a refused trigger fails, the sweep does not retry it (it scans only waiting triggers); a later redelivery or an adopt covers it.
- Two members press adopt at once: one run; the other gets 409 (runs unique on project and trigger comment id) (BR-14).
- Spawner for the command deleted or disabled, connection needs a reconnect, max runs reached, or an active run of the same spawner on the ticket at adopt time: adoption answers 409 with the reason in the detail, no run, and the trigger stays adoptable (BR-16).
- Org suspended at adopt time: suspended org → 403 by the guard (`checkTenantAccess` reason `org-suspended`, ADR 0104), no lookup, no run; the router's 409 is never reached for it.
- Claiming run's owner lost `run:create`: `ignored_owner_not_permitted`, no notice (BR-3).
- One claim, while a different person's run was live in the project at the comment's time: the claiming run's owner owns the run (BR-21).
- A PR linked to an issue whose run is live, and no run claimed the comment: refused after the hold with the notice; the linked-issue rule is gone (BR-22).
- Exactly one run live on the ticket (or in the project), and no claim: refused after the hold with the notice; the single-live-run rule is gone (BR-23).
- Owner user deleted (owner set null on the claiming run): refused unlinked with the notice (BR-6).
- Runs in flight at deploy have no claims for comments they posted before the hook update: those hops are refused with the notice and are adoptable.
- Edited bot comment (spec gap G3, decider for Minh): GitHub and GitLab polling read by `updated_at`, so an edit is delivered again under the same comment id and follows the redelivery rule above: its new event finishes `duplicate_comment`, no second pending trigger, the same `hold_until`, at most one run.

### Tenancy and permission

- Claims are stored and read per org (`withOrg`) and filtered by project; only the same project's runs count (AGENTS.md rule 4).
- A claim's org, project and run come from the desk's own record of the run whose pod reported it, never from the pod's line; the line carries comment ids only, so a pod cannot claim on behalf of another run, project or org (AGENTS.md rules 4 and 6).
- The owner of a bot hop is never the presser or any comment-named person; only the claiming run's owner. A claim can only hand a run to the claiming run's own owner, so no one gains access.

Per route, query and workflow:

| Surface | Permission | Level | Tenant data touched |
| ------- | ---------- | ----- | ------------------- |
| `POST /api/projects/:projectId/pending-triggers/:pendingTriggerId/runs` (adopt) | `run:create` (`any`; no `own` form exists) | project | the pending trigger (looked up in the session's org and the path's project only), its refused inbound event (command, args), the new run |
| `GET /api/projects/:projectId/ignored` (existing) | `project:read` (unchanged) | project | inbound events of the project, plus the `pendingTriggerId` of a same-project pending trigger |
| Intake of a bot comment (webhook and poll) | the claiming run's owner must hold `run:create` | project | claims of the project, pending trigger of the comment, inbound event, the new run |
| Worker claim writer (`followPodLogs`, kind `posted_comments`) | none (system); org, project and run come from the followed run's row | project | claims of that run, pending triggers of that project with those comment ids, the new run |
| Outbox sweep | none (system); `waiting_pending_triggers()` returns (org_id, id) only, then each trigger is read in `withOrg` | project | the waiting pending trigger, its inbound event, the new run |

- Adopt guard order per ADR 0104, in this order: 401 without a session; 409 when the session's active org does not match the request's org; 403 when the caller is not a member of the org; 403 when the org is suspended (`checkTenantAccess` reason `org-suspended`); 403 without `run:create`, before any lookup; 404 for a pending trigger of another org or another project, an unknown id, or a project outside the caller's scope.
- Tenant data touched overall: claims (org, project, run, comment id), the refused inbound event (command, args), the new run.

### Lifecycle, compatibility and side effects

- Claims: created by the worker from the pod log; never changed; kept as long as the run exists ("the claim stays in the database"); removed with the run or project.
- Refused bot command: its command and args are stored with its pending trigger (new storage); kept with the event; no expiry.
- Adopted run: frozen like a command run; owner and `triggered_by` = the presser, `trigger_source` `manual` (the Run now precedent in ADR 0106 "Spawners": "The run is the presser's").
- Audit: no audit row, as Run now writes none; the run records owner and presser.
- Trigger kind is derived, not stored (answers.md T2): `origin_run_id` set = bot hop; a comment run with null origin = person; `trigger_source = 'manual'` with a ticket plus a `pending_triggers` row with status `adopted` and `run_id` = the run = adopted bot command.
- Behaviour change: the linked-issue and clock rules (BO-1 to BO-3 of the 2026-11-21 bot trigger owner design) are removed; a bot hop with no claim that used to start (single live run) is now refused with the notice. BO-4 (notice once per comment) and BO-5 (`run:create`) are kept.
- In-flight chains at deploy: refused once, adoptable. Existing runs keep their owner and origin run. Existing refused events have no stored args and are not adoptable (guessing args would run a different command).
- Side effects a user sees: the existing fixed notice on the ticket for a refused bot command, once per comment, after the hold (text unchanged); a run started by an adopted command posts the same start comments as any run (ADR 0108); an adopted event leaves the Ignored list; Ignored list rows gain `pendingTriggerId` (non-null only while the bot command is refused as unlinked, whether after the hold or at once); the run API shows the owner (`ownerUserId`, exists today), while origin run and trigger kind are not shown.
- The access tests that pin the clock and linked-issue rules are replaced, with the go-ahead given at gate AR (answers.md, decider for Minh): the clock and linked-issue groups of `packages/core/test/access/run-owner.int.test.ts`, `packages/core/src/access/run-owner-desk-author.int.test.ts`, and the `packages/core/test/intake.int.test.ts` case "matched by the comment time". Each removed case gets a claim-based counterpart at least as strict.
- ADRs 0105, 0106, 0107 and 0108 are rewritten in place in the same PR, `review:sensitive`.

### Out of scope

As stated by the requirement and the human's scope ("keep scope small, focus on main problem, no ui no local e2e , mock e2e allowed"):

- Web UI (adopt ships as an API only).
- Running local stack e2e.
- Provider features: per-run bot accounts, extra Apps, delegated user tokens, audit logs.
- Any clock or time-window guess, even as a fallback.
- Any skill, wrapper, marker or tool that the agent must use.
- Building on the credential broker.
- Jira ("later"). Trello and Jira get no comment-id declaration: their boards never reach the bot-owner path (`process-ticket-event.ts:579-582`).

## Architecture

Confirmed by the human at planning time.

### Overview

```mermaid
flowchart LR
    subgraph Pod["Run pod (runner)"]
        HOOK["after-tool hook, every tool (claude, codex, opencode runner)"]:::changed
        CC["comment-claims.mjs (images/runner/agents)"]:::new
    end
    subgraph Worker["apps/worker"]
        FOLLOW["followPodLogs (run.activities.impl.ts)"]:::changed
        SWEEP["outbox sweep activity (30 s schedule)"]:::changed
    end
    subgraph Core["packages/core"]
        PARSER["log-parser: kind posted_comments"]:::changed
        JOB["job-spec: AGENTDESK_COMMENT_ID_SHAPES"]:::changed
        INTAKE["process-ticket-event + run-owner (claim rule)"]:::changed
        PT["pending-trigger.ts: resolve, refuse, adopt"]:::new
    end
    subgraph Api["apps/api"]
        ADOPT["pending-triggers module (adopt route)"]:::new
        IGN["runs.service ignored list"]:::changed
    end
    PG[("Postgres: run_comment_claims, pending_triggers")]:::new
    SCM["SCM (GitHub, GitLab) via plugin host"]
    TEMP["Temporal: run workflow"]

    JOB -->|"comment id shapes env"| HOOK
    HOOK -->|"tool result + input"| CC
    CC -->|"agentdesk: posted base64 ids"| FOLLOW
    FOLLOW --> PARSER
    FOLLOW -->|"insert claims (withOrg)"| PG
    FOLLOW -->|"resolve matching triggers"| PT
    SCM -->|"webhook / poll bot comment"| INTAKE
    INTAKE -->|"lookup claims, hold or refuse"| PG
    INTAKE -->|"redelivery"| PT
    SWEEP -->|"waiting_pending_triggers()"| PT
    PT -->|"refusal notice, ticket fetch"| SCM
    PT -->|"startRunWorkflow"| TEMP
    ADOPT -->|"adopt (run:create)"| PT
    IGN -->|"pendingTriggerId"| PG

    classDef new fill:#d4f7d4,stroke:#2a7a2a
    classDef changed fill:#fff2c2,stroke:#a07a00
```

Layering follows AGENTS.md rule 2 (apps → core → db, contracts; web → contracts; no app imports another).

- Runner (agent plugin runner dirs and `images/runner/agents/`): after-tool hooks find comment ids and print `agentdesk: posted <base64>`.
  - `plugins/claude-agent/runner/managed-settings.json`: the PostToolUse matcher becomes `*` (managed, the repo cannot turn it off, ADR 0107). `hook.mjs` PostToolUse calls the claims module; the activity mapping still acts only on its four tools.
  - `plugins/codex-agent/runner/hook.mjs`: PostToolUse (already `*`) calls the claims module.
  - `plugins/opencode-agent/runner/hook.mjs`: on `session.tool.success` (content), with the input remembered from `session.tool.called` by call id. Agent call (below): OpenCode is covered too.
  - New neutral module `images/runner/agents/comment-claims.mjs` (next to `activity-line.mjs`, copied by the Dockerfile line 51): flattens the tool result to text, applies the shapes, keeps an id only if it is in the result, not in the tool input, and the only id found; prints `agentdesk: posted <base64 JSON list>`. Uses `node:*` only.
  - Only ids leave the pod, never tool output (ADR 0110 §adapters).
- `packages/plugin-sdk`: `CodePart.commentIdShapes`, data a code plugin declares: `CommentIdShape = { kind: 'link'; pattern: <regex source, one capture group> } | { kind: 'json'; field: string; whenKey: string }`, Zod-validated like `secretShapes` (`isRegExpSource` in `packages/plugin-sdk/src/manifest.ts`). Optional: omitted means no claims, so the hop is refused (fail closed).
- Provider plugins (AGENTS.md rule 3: patterns live only in plugins):
  - `plugins/github-scm`: link `#issuecomment-(\d+)` (`html_url` and `gh` output carry it); json field `id` when key `issue_url` is present (the REST issue-comment object, `board.ts:54`; an issue or PR object has no `issue_url`, so its `id` is not taken). Never `node_id`. With both `html_url` and `id` in one result, link and json give one id (the hook dedupes before the "only id found" check).
  - `plugins/gitlab-scm`: link `#note_(\d+)`; json field `id` when key `noteable_type` is present (the note id, not the discussion id).
  - `plugins/fake-scm`: a link shape for its fake comment URLs. Agent call (below).
  - Trello, Jira: none now (their boards do not reach the bot path, `process-ticket-event.ts:579-582`).
  - Poll and webhook give one id (BR-10): each code plugin's poll reports the same comment id as its webhook: GitHub `String(c.id)` from the comments API (`plugins/github-scm/src/board.ts:156`, used by `pollChangeRequestEvents`, `code.ts:296`) and `String(p.comment.id)` from the webhook (`webhook.ts:81`); GitLab `String(note.id)` on issue poll (`board.ts:97`), MR poll (`code.ts:173`) and webhook (`webhook.ts:110`). A claim therefore matches the comment whichever channel delivers it. This is existing behaviour, so no code change; the tests pin it (Testing N4).
- `packages/core`:
  - `kube/log-parser.ts`: new kind `posted_comments`.
  - `kube/job-spec.ts`: pod env `AGENTDESK_COMMENT_ID_SHAPES` = JSON of the code plugin's shapes, Zod-parsed like `AGENTDESK_RUNNER_TOOLS` (~479-506), in the env shared by fresh and resume pods. Plugin data, never ticket, comment or repo text (rule 6).
  - `access/run-owner.ts`: the bot owner is the owner of the one run in the project that claimed the comment id; the clock and linked-issue steps of `findOrigin` are removed.
  - `intake/process-ticket-event.ts`: hold, immediate refusal rows, redelivery.
  - New `intake/pending-trigger.ts`: resolve, refuse and adopt, shared by api and worker (backend.md §1: shared logic in core).
  - `intake/sweep.ts`: the sweep also settles waiting triggers; its deps type grows.
- `packages/db`: two tables, one definer function, migration 0085.
- `apps/worker`: stores claims from pod logs, then resolves matching triggers that are waiting or refused unlinked; the outbox sweep also settles waiting triggers.
- `apps/api`: adopt route (`pending-triggers` module); the ignored list gains `pendingTriggerId`.
- `apps/web`: no UI. Only the MSW mock fixtures of `IgnoredEventDto` get `pendingTriggerId: null` (contract tests).

Worker flow:

- No new workflow or signal. Agent call (below): the claim writer resolves at once, and the existing 30 s outbox sweep (`apps/worker/src/schedules.ts`, `packages/core/src/intake/sweep.ts`) closes the race and the hold; it reuses a durable schedule (backend.md: no `setInterval`).
- `followPodLogs` (`apps/worker/src/activities/run.activities.impl.ts` ~1669): kind `posted_comments` → insert claims (on conflict do nothing: a replayed line is a no-op), then for pending triggers of this project with those comment ids whose status is `waiting`, or `refused` with reason `ignored_owner_unlinked`, call core `resolvePendingTrigger`, then `startRunWorkflow` after commit.
- Claim identity: the org_id, project_id and run_id of each claim are taken from the run row of the pod being followed (the activity's RunContext or loaded run), never from the `posted` line. The line carries comment ids only (a base64 JSON list of strings, each 1..64 chars); anything else in it is dropped by the parser (AGENTS.md rules 4 and 6: pod output is untrusted).
- `resolvePendingTrigger` (one rule, three callers: claim writer, redelivery, sweep): fetch the ticket bounded (outside the transaction), then a `withOrg` transaction, advisory lock `projectId:commentId` (same key as intake), re-read the row. It acts only when status is `waiting`, or `refused` with reason `ignored_owner_unlinked`; rows that are `started`, `adopted` or refused `ignored_owner_not_permitted` are never resolved again (return, no change).
  - Exactly one claiming run whose owner holds `run:create` (from either state) → run through `routeEvent` with that run's owner, `origin_run_id` = the claiming run, `inbound_event_id` = the pending row's original inbound event; row `started`, `run_id` set; that original event's outcome `run_created` (it leaves the Ignored list). A refused row's notice was already posted, so no second notice. The run insert, unique on (project, trigger_comment_id), keeps it once.
  - On a `waiting` row, the settle outcomes are: two or more claims or an ownerless claimer → refused `ignored_owner_unlinked` with the notice once; one claim whose owner lacks `run:create` → refused `ignored_owner_not_permitted`, no notice; zero claims → stays waiting.
  - On a refused-unlinked row, anything else (zero claims, two or more, ownerless, owner without `run:create`) → row, reason and outcome unchanged, no second notice; it stays adoptable. Agent call (below).
- The owner is never picked by time: resolve, sweep and adopt never read `comment_created_at` (or any run's start or end time) to choose the owner; only the claim rows decide. `comment_created_at` is stored only so the event can be routed again (`routeEvent` input).
- Redelivery (webhook and poll, retry, a later poll of the same comment): intake finds the existing `pending_triggers` row (unique on project_id, comment_id), opens no new hold, inserts no row, and calls `resolvePendingTrigger` under the same `projectId:commentId` advisory lock: exactly one claiming run with a permitted owner → start the run and set the row `started`; otherwise (zero claims, two or more, ownerless, or the row already started, adopted or refused not permitted) leave the row and its outcome as they are.
- Redelivery event: a retry or poll comes with a new delivery id, so intake writes a new `inbound_events` row as today. That new row always finishes `duplicate_comment` (detail "a pending trigger already exists for this comment"), whether or not the resolve started the run. When the run starts, the pending row's original inbound event becomes `run_created` and is the run's `inbound_event_id`; the new event is not linked to the run. This reuses the existing `duplicate_comment` outcome (`process-ticket-event.ts` ~699, ~709), so no new outcome value.
- Sweep: scans only `waiting` rows (`waiting_pending_triggers()`); for each, it resolves if claims exist; if `hold_until <= now()` (DB clock) it refuses (status `refused`, reason and inbound outcome `ignored_owner_unlinked`, notice once). It never refuses or rescans a refused row. The wait decides only when to refuse.
- Sweep wiring (required): the outbox sweep activity now needs the plugin host (ticket fetch for routing, refusal notice comment) and the provider-side deps the intake path already uses (pod config for the run start, log). `apps/worker/src/activities/index.ts` changes `sweepOutbox: () => sweepOutbox({ db, starter })` to pass `host: deps.host` and those deps (like `fireSpawner`), and the core `sweepOutbox` deps type grows to match. `apps/worker/test/activities-wiring.test.ts` gets a case that the sweep is built with the host.
- Hold: constant `PENDING_TRIGGER_HOLD_SECONDS = 600` in core intake, no setting or env var; `hold_until = now() + 600 s` set in SQL, compared on the DB clock by the sweep; a claim arriving earlier resolves at once (answers.md T1).
- Inbound event while held: outcome `pending_owner` (not `ignored_`, so not in the Ignored list or the ignored count); becomes `run_created`, `ignored_owner_unlinked` or `ignored_owner_not_permitted` when settled. Agent call (below). `IgnoredEventDto.outcome` is `z.string()`, so web is unaffected.
- Which bot commands get a row: every bot command (parsed, with an enabled command spawner) that intake does not start at once. Held (zero claims) → status `waiting`, `hold_until = now() + 600 s`. Refused at once as unlinked (two or more claiming runs, claiming run has no owner) → status `refused`, reason `ignored_owner_unlinked`, `hold_until` null. Owner without `run:create` → status `refused`, reason `ignored_owner_not_permitted`, `hold_until` null (kept as a record, not adoptable). Only a parsed command with an enabled command spawner is held. Agent call (below).
- A refused human comment and any event from before the change have no pending trigger row, so there is no id to adopt (an unknown id is 404).
- Failure half way: claim stored but resolve threw on a `waiting` row → the sweep retries within 30 s. A notice post failure is logged only (as today).
- Accepted limit (decider for Minh, gate AR second ask): a late claim on a refused-unlinked row whose resolve throws is not retried by the sweep (it scans waiting rows only); a later redelivery or an adopt covers it. Logged as `pending trigger resolve failed` (pendingTriggerId, runId).

### Data model

Migration: `packages/db/migrations/0085_comment_claims_pending_triggers.sql` (drizzle generate plus the hand-written definer function), with its meta snapshot and journal entry. No applied migration is edited (rule 8). No backfill: both tables start empty. Every read and write goes through `withOrg` and is filtered by `project_id` (rule 4).

Migration number (spec gap G1, decider for Minh): this change keeps 0085. The draft credential-broker spec (`docs/superpowers/specs/2026-12-20-credential-broker-design.md`) also claims 0085 to 0087 for its step 3 (its plan Task 43, not landed). Whichever PR merges second renumbers its migrations to the next free numbers and regenerates their snapshot and journal entries at rebase. The plan's DB task ends with a step that checks `packages/db/migrations` on main just before merge and renumbers if 0085 is taken. No applied migration is touched.

```mermaid
erDiagram
    projects ||--o{ run_comment_claims : "has (new)"
    runs ||--o{ run_comment_claims : "claims posted comments (new)"
    projects ||--o{ pending_triggers : "has (new)"
    inbound_events |o--o| pending_triggers : "original event of (new)"
    runs |o--o| pending_triggers : "started or adopted run (new)"
    user |o--o{ pending_triggers : "adopted by (new)"
    runs |o--o{ runs : "origin_run_id (existing)"
```

#### run_comment_claims (new; scope: project)

| Field | Type | Null | Default | Key / index | Change | Notes |
| ----- | ---- | ---- | ------- | ----------- | ------ | ----- |
| id | uuid | no | random | pk | added | |
| org_id | uuid | no | | | added | from the followed run's row |
| project_id | uuid | no | | fk → projects (on delete cascade); index (project_id, comment_id) | added | from the followed run's row |
| run_id | uuid | no | | fk → runs (on delete cascade); unique (run_id, comment_id) | added | from the followed run's row, never from the `posted` line |
| comment_id | text | no | | check length 1..64 | added | equals `TicketEvent.commentId` |
| created_at | timestamptz | no | now() | | added | |

RLS: `orgPolicy()` (org isolation, FORCE RLS); project scope by `project_id` filter in every query.

#### pending_triggers (new; scope: project)

| Field | Type | Null | Default | Key / index | Change | Notes |
| ----- | ---- | ---- | ------- | ----------- | ------ | ----- |
| id | uuid | no | random | pk | added | the `pendingTriggerId` |
| org_id | uuid | no | | no fk (as other org-scope tables) | added | |
| project_id | uuid | no | | fk → projects (on delete cascade); unique (project_id, comment_id) | added | |
| inbound_event_id | uuid | yes | | fk → inbound_events (on delete set null) | added | the original held or refused event |
| comment_id | text | no | | check length 1..64; in unique (project_id, comment_id) | added | |
| side | text | no | | check in ('board', 'code') | added | |
| ticket_ref | text | no | | | added | |
| ticket_kind | text | yes | | check in ('issue', 'pr') | added | `TicketEvent.ticketKind` is optional |
| command | text | no | | | added | stored command of the bot comment |
| args | text | yes | | | added | stored args; untrusted text, used only as the run's args |
| author | text | no | | | added | `TicketEvent.author` is required |
| author_external_id | text | yes | | | added | `TicketEvent.authorId` is optional, as is `inbound_events.author_external_id` |
| comment_created_at | text | no | | | added | the raw `TicketEvent.createdAt` string, stored as-is so the event can be routed again without parsing; never used to pick the owner; text, not timestamptz, so a bad provider date cannot fail the insert |
| channel | text | no | | check in ('webhook', 'poll') | added | |
| status | text | no | | check in ('waiting', 'refused', 'started', 'adopted'); partial index (hold_until) where status = 'waiting' | added | |
| reason | text | yes | | check in ('ignored_owner_unlinked', 'ignored_owner_not_permitted') | added | the ignored outcome when refused |
| hold_until | timestamptz | yes | | in the partial index | added | `now() + 600 s` when waiting; kept when refused after the hold; null when refused at once |
| run_id | uuid | yes | | fk → runs (on delete set null); no status check, because the set null on delete would break one | added | the started or adopted run |
| adopted_by_user_id | text | yes | | fk → user (on delete set null) | added | the presser |
| created_at | timestamptz | no | now() | | added | |
| updated_at | timestamptz | no | now() | | added | |

Row checks: `reason` is not null exactly when `status = 'refused'`; `status = 'waiting'` requires `hold_until` not null.

RLS: `orgPolicy()` (org isolation, FORCE RLS); project scope by `project_id` filter in every query.

Column types and nulls (spec gap G2, decider for Minh): timestamps follow the `ts()` helper (timestamptz) and the conventions of `packages/db/src/schema/app.ts`; a field that is optional in `TicketEvent` (`packages/plugin-sdk/src/values.ts`) is a nullable column. `run_comment_claims` is as in its table above.

If `inbound_event_id` has gone null (the event was deleted), resolve and adopt still start the run, with the run's `inbound_event_id` null and no outcome update. Agent call (below).

#### waiting_pending_triggers() (new function)

SECURITY DEFINER, returning (org_id, id) only of `waiting` rows, like `queued_runs_without_workflow` (`packages/db/src/functions.ts`, migrations 0001 and 0070). The sweep then reads each row in `withOrg`.

#### runs (unchanged)

No column change; RunDto unchanged (answers.md T2). `owner_user_id` and `origin_run_id` (`packages/db/src/schema/app.ts` 560-562) carry the owner and the exact previous run. An adopted run uses `trigger_source` `manual` (already allowed with a ticket by `runs_ticket_check`, migration 0079) and is named by its pending trigger (status `adopted`, `run_id`).

### API

| Method | Path | Who may call it | Request | Response | Contract |
| ------ | ---- | --------------- | ------- | -------- | -------- |
| POST | `/api/projects/:projectId/pending-triggers/:pendingTriggerId/runs` | `run:create`, project level (`routeAccess['pendingTriggers.runsCreate'] = project('run:create')`) | no body | 201 `{ runId }` (`RunNowResponse`, reused); 401 no session; 409 org mismatch; 403 not a member, org suspended, or no `run:create` (all before any lookup); 404 unknown id, other project, other org, or project outside scope; 409 for a state or router refusal (after the lookup) with a detail saying why | new `routes.pendingTriggers.runsCreate` in `packages/contracts/src/routes.ts` |
| GET | `/api/projects/:projectId/ignored` (existing) | `project:read`, project level (unchanged) | unchanged | rows gain `pendingTriggerId: Id.nullable()` | `IgnoredEventDto` in `packages/contracts/src/schemas/projects.ts` |

Adopt (`pendingTriggers.runsCreate`):

- Guard order unchanged (ADR 0104; full order under Tenancy and permission); the trigger is looked up with `project_id` after the permission check.
- Suspended org → 403 by the guard, no lookup, no run; it is not one of the 409 cases below.
- 409 when the trigger is not `refused` with reason `ignored_owner_unlinked` (still waiting, started, adopted, or refused as `ignored_owner_not_permitted`), or when the router refuses it now (max runs, active run, labels, rule off) (answers.md T3).
- Adopt does not read `comment_created_at` or any time to pick the owner; the owner is the presser.
- In one `withOrg` transaction under the `projectId:commentId` advisory lock: pending status `adopted`, `run_id`, `adopted_by_user_id`; inbound event outcome `run_created`, so it leaves the Ignored list. Agent call (below).
- Run: owner and `triggered_by` = presser, `origin_run_id` null, `trigger_source` `manual`, `trigger_comment_id` = the bot comment id (the runs unique key stops a second adoption and a late claim), `inbound_event_id` = the refused event.
- Response shape: the existing `RunNowResponse` (`{ runId }`) is reused. Agent call (below).
- No new permission or role, so no `packages/contracts/src/access.ts` change.

Ignored list:

- Rows gain `pendingTriggerId` (left join on `inbound_event_id`, same project). Non-null only when the pending row has status `refused` and reason `ignored_owner_unlinked`; a `not_permitted` row, a waiting, started or adopted row, a human refusal and a pre-change event show null. Path unchanged. Agent call (below).

No WebSocket or terminal change. The webhook route is unchanged and its signature check is untouched.

Naming: every path follows `docs/conventions/backend.md` §12 (plural nouns, lowercase-hyphen, resource-named params, two ids deep, project data under `/projects/:projectId`, create = `POST` 201), with the `POST /api/rules/:ruleId/runs` precedent; the ignored path is kept as it is.

### Folder structure

```text
packages/db/
├── migrations/
│   ├── 0085_comment_claims_pending_triggers.sql   # A  two tables, RLS, waiting_pending_triggers()
│   └── meta/
│       ├── 0085_snapshot.json                     # A  drizzle snapshot
│       └── _journal.json                          # M  journal entry for 0085
├── src/
│   ├── schema/
│   │   └── app.ts                                 # M  run_comment_claims, pending_triggers
│   └── functions.ts                               # M  waiting_pending_triggers()
└── test/
    ├── migrate.int.test.ts                        # M  0085 on existing data, cascades
    ├── pending-triggers.int.test.ts               # A  check constraints and nulls of pending_triggers (N18)
    ├── rls.int.test.ts                            # M  both tables in the inserts map
    ├── tenant-isolation-catalog.int.test.ts       # M  both tables pass the catalog
    └── functions.int.test.ts                      # M  waiting_pending_triggers()

packages/plugin-sdk/
├── src/
│   └── plugins.ts                                 # M  CodePart.commentIdShapes + Zod
└── test/
    └── schemas.test.ts                            # M  commentIdShapes schema cases

plugins/
├── github-scm/
│   ├── src/code.ts                                # M  link #issuecomment-(\d+), json id when issue_url
│   └── test/
│       ├── code.test.ts                           # M  shape vs webhook and poll commentId
│       └── fixtures/                              # A  synthetic tool-result fixtures
├── gitlab-scm/
│   ├── src/code.ts                                # M  link #note_(\d+), json id when noteable_type
│   └── test/
│       ├── code.test.ts                           # M  shape vs webhook and poll commentId
│       └── fixtures/                              # A  synthetic tool-result fixtures
├── fake-scm/
│   ├── src/code.ts                                # M  link shape for fake comment URLs
│   └── test/code.test.ts                          # M  shape vs webhook commentId
├── claude-agent/runner/
│   ├── managed-settings.json                      # M  PostToolUse matcher *
│   ├── hook.mjs                                   # M  PostToolUse calls comment-claims
│   └── test/
│       ├── claude-hook.test.ts                    # M  wiring, matcher, posted line
│       └── fixtures/claude-hooks/post-tool-*.json # A  synthetic PostToolUse payloads
├── codex-agent/runner/
│   ├── hook.mjs                                   # M  PostToolUse calls comment-claims
│   └── test/
│       ├── codex-hook.test.ts                     # M  wiring
│       └── fixtures/codex-hooks/events.jsonl      # M  new synthetic PostToolUse lines
└── opencode-agent/runner/
    ├── hook.mjs                                   # M  session.tool.success with remembered input
    └── test/
        ├── opencode-hook.test.ts                  # M  wiring
        └── fixtures/opencode-hooks/               # M  synthetic session.tool.called / success payloads

images/runner/
├── agents/
│   └── comment-claims.mjs                         # A  neutral id extractor, prints agentdesk: posted
└── test/
    ├── comment-claims.test.ts                     # A  all extraction rules
    └── fixtures/comment-claims/                   # A  scrubbed hook payloads (a)-(h)

packages/core/
├── src/
│   ├── kube/
│   │   ├── log-parser.ts                          # M  kind posted_comments
│   │   ├── log-parser.test.ts                     # M  posted line cases
│   │   └── job-spec.ts                            # M  AGENTDESK_COMMENT_ID_SHAPES env
│   ├── access/
│   │   ├── run-owner.ts                           # M  claim lookup; clock and linked-issue steps removed
│   │   └── run-owner-desk-author.int.test.ts      # M  clock cases replaced by claim counterparts
│   └── intake/
│       ├── process-ticket-event.ts                # M  hold, immediate refusal rows, redelivery
│       ├── pending-trigger.ts                     # A  resolvePendingTrigger, refuse, adopt
│       └── sweep.ts                               # M  settles waiting triggers; deps type grows
└── test/
    ├── intake.int.test.ts                         # M  bot blocks seed claims; describe "pending trigger"
    ├── intake-side-polling.int.test.ts            # M  poll after claim; edited comment redelivered (N17)
    ├── access/run-owner.int.test.ts               # M  clock and linked-issue groups replaced
    ├── kube/job-spec.test.ts                      # M  shapes env case
    └── fixtures/bot-comment.ts                    # M  rewritten; seedClaim, seedPendingTrigger

apps/worker/
├── src/activities/
│   ├── run.activities.impl.ts                     # M  store claims, resolve matching triggers
│   └── index.ts                                   # M  sweepOutbox gets host + deps
└── test/
    ├── activities-wiring.test.ts                  # M  sweep built with the plugin host
    └── run.activities.int.test.ts                 # M  posted line → claim → chained run; late claim

apps/api/
├── src/
│   ├── pending-triggers/
│   │   ├── pending-triggers.controller.ts         # A  adopt route
│   │   └── pending-triggers.service.ts            # A  calls core adopt
│   ├── app.module.ts                              # M  registers the pending-triggers module
│   └── runs/
│       └── runs.service.ts                        # M  ignored list pendingTriggerId
└── test/
    └── pending-triggers.int.test.ts               # A  adopt route and ignored list cases

packages/contracts/
└── src/
    ├── routes.ts                                  # M  routes.pendingTriggers.runsCreate
    ├── route-access.ts                            # M  project('run:create') entry
    ├── route-access.test.ts                       # M  new route entry
    ├── role-matrix.test.ts                        # M  new route entry
    └── schemas/
        └── projects.ts                            # M  IgnoredEventDto.pendingTriggerId

apps/web/
├── src/mocks/
│   ├── dto/projects.ts                            # M  pendingTriggerId: null on ignored fixtures
│   └── msw/
│       ├── e2eLists.ts                            # M  pendingTriggerId: null where it builds IgnoredEventDto
│       └── db.ts                                  # M  pendingTriggerId: null where it builds IgnoredEventDto
└── e2e/local/
    ├── rbac-triggers.spec.ts                      # M  claim rule; BO-1 case replaced (written, not run)
    └── run-author.spec.ts                         # M  claim rule (written, not run)

docs/adr/
├── 0105-provider-plugins-and-connections.md       # M  CodePart commentIdShapes
├── 0106-ticket-intake-and-triggers.md             # M  bot owner rule, hold, redelivery, adopt route
├── 0107-run-sandbox-and-secrets.md                # M  managed after-tool hook on all tools, known gap
└── 0108-run-lifecycle.md                          # M  posted line ids only, claim identity, sweep deps
```

### Third-party libraries

| Library | New or existing | Used for | Approval |
| ------- | --------------- | -------- | -------- |
| zod | existing | shape schema, env parse, line parse | existing |
| drizzle-orm | existing | schema and queries for the two tables | existing |
| @temporalio/* | existing | run workflow start, outbox sweep schedule | existing |
| node:* built-ins | existing | runner hook module | existing |

### Services and integrations

| Service | New or existing | How it is used |
| ------- | --------------- | -------------- |
| Postgres | existing | two new tables and one definer function |
| Temporal | existing | the existing outbox sweep schedule; run workflow start |
| Kubernetes via KubeGateway | existing | one new pod env var |
| Provider APIs via the plugin host | existing | ticket fetch and refusal notice comment, as today |

### Configuration

| Name | Kind | Added or changed | Where it is set | Default | Used by | Purpose |
| ---- | ---- | ---------------- | --------------- | ------- | ------- | ------- |
| `AGENTDESK_COMMENT_ID_SHAPES` | env var | added | pod env, built by the worker in `packages/core/src/kube/job-spec.ts` (not a ConfigSchema var, not in `.env.example`) | the code plugin's declared shapes; absent shapes give no claims | runner after-tool hooks (`comment-claims.mjs`) | tells the hook where the comment id sits in a tool result |

No new setting or flag. The hold is a code constant (`PENDING_TRIGGER_HOLD_SECONDS = 600` in core intake), not configuration.

### Other decisions

- Events and live updates: no new stream. A resolved or adopted run emits the existing run status notify. Reconnect behaviour is unchanged.
- Secrets: no new secret. Tool output is read in the pod only; ids carry no secret. Claims and pending rows hold ids, command and args (args are already stored on runs). Logs carry counts and ids only.
- Provider-agnostic names (rule 3): tables `run_comment_claims` and `pending_triggers`, route `pending-triggers`, protocol word `posted`.
- Observability: `intake run owner decided` gains a `claims` count and `pending`; the worker logs `comment claims stored` (runId, count).
- Owner decision fails closed: zero claims after the hold, two or more claims, or an ownerless claimer → `ignored_owner_unlinked` with one fixed notice (existing once-per-comment check, `process-ticket-event.ts` ~774), adoptable; every such refusal has a `pending_triggers` row. Owner without `run:create` → `ignored_owner_not_permitted`, no notice, row kept with its reason, `pendingTriggerId` null, adopt answers 409 (answers.md T3; BO-5).
- Late claim: a claim stored after the hold on a refused-unlinked row starts the run with the claiming run's owner (one notice in total).
- Old pods at deploy (no hook) post no claims: their hops are refused after the hold and can be adopted.
- Scale: one claim row per posted comment; lookups by (project_id, comment_id); rows go with the run (cascade).
- Sensitive paths: run Job/runner (hooks, job env), intake owner resolution (auth), RLS/`withOrg` tables, migration. `review:sensitive` and a high-effort security review.
- ADRs: 0105, 0106, 0107 and 0108 are rewritten in place in the same PR under `review:sensitive` (signed off at gate AR): 0106 (bot owner rule, hold, redelivery, adopt route), 0107 (managed after-tool hook on all tools, known gap), 0108 (`posted` line carries comment ids only, claim identity from the run row, sweep role and its plugin-host deps), 0105 (CodePart `commentIdShapes`). No new ADR.
- Known gap (requirement): if the posting run's output hides the comment id and another run's tool shows that id on its own, the hop goes to the wrong owner. This cannot raise anyone's access: a claim only gives a run to the claiming run's own owner, and a forged claim next to the real one makes two claims, so that hop is refused. The agent can print protocol lines (ADR 0107, known gaps).
- Trello comment-id declaration dropped (decider for Minh): its board never reaches the bot-owner path; add a declaration only if Trello ever becomes a code connection.

## Testing

Confirmed by the human at planning time.

Human scope: "keep scope small, focus on main problem, no ui no local e2e , mock e2e allowed". Mock e2e drives the SPA on MSW only and no screen changes, so no mock spec can observe any BR; every BR is proved at the lowest layer that crosses the parts involved (AGENTS.md › Workflow allows a stated reason plus the lowest layer).

| Rule | Behaviour | Layer | Where the test lives | E2E env |
| ---- | --------- | ----- | -------------------- | ------- |
| BR-1 | Bot comment while two runs are live starts a run owned by the claiming run's owner, `origin_run_id` = that run (#595/#602 replay: runs 347 and 348 live, claim by 348); failing test first | integration | `packages/core/test/intake.int.test.ts`, `packages/core/test/access/run-owner.int.test.ts` | — |
| BR-2 | Chain: posted line through the real follow activity → claim row → waiting trigger resolves → chained run with owner and origin | integration | `packages/core/test/intake.int.test.ts`, `apps/worker/test/run.activities.int.test.ts` | — |
| BR-3 | Owner without `run:create` → `ignored_owner_not_permitted`, no notice; N13 (j) waiting row with an unpermitted single claimer → refused not permitted, `pendingTriggerId` null, not refused as unlinked by a later sweep | integration | `packages/core/test/access/run-owner.int.test.ts`, `packages/core/test/intake.int.test.ts` | — |
| BR-4 | Held, claim arrives within the wait → run starts (resolve function and worker claim-then-resolve path) | integration | `packages/core/test/intake.int.test.ts` (describe "pending trigger"), `apps/worker/test/run.activities.int.test.ts` | — |
| BR-5 | No claim by `hold_until` (set in the past in SQL) → sweep refuses once with the existing notice | integration | `packages/core/test/intake.int.test.ts` (describe "pending trigger") | — |
| BR-6 | Two claims or ownerless claimer at intake → row `refused` / `ignored_owner_unlinked` / `hold_until` null, one notice, no hold, adoptable (N12); N13 (i) second claim on a waiting row through the claim writer → refused unlinked, one notice, adopt 201 | integration | `packages/core/test/intake.int.test.ts`, `packages/core/test/access/run-owner.int.test.ts`, `apps/api/test/pending-triggers.int.test.ts` | — |
| BR-7 | Read, list and no-id results print no claim; no claim → held, then refused | unit, integration | `images/runner/test/comment-claims.test.ts`, `plugins/*-agent/runner/test/*-hook.test.ts`, `packages/core/test/intake.int.test.ts` | — |
| BR-8 | Claiming run finished before the comment arrives → run starts | integration | `packages/core/test/intake.int.test.ts`, `packages/core/test/access/run-owner.int.test.ts` | — |
| BR-9 | Claim by a run of another project or org never counts | integration | `packages/core/test/intake.int.test.ts`, `packages/core/test/access/run-owner.int.test.ts` | — |
| BR-10 | Webhook + poll + claim-resolve + sweep → one run (fixed-round concurrency case, ~1688 pattern); poll after claim | integration | `packages/core/test/intake.int.test.ts`, `packages/core/test/intake-side-polling.int.test.ts` | — |
| BR-11 | Member adopts → 201, run owned by presser, origin null, `trigger_source` manual, stored command and args, event leaves the Ignored list | integration, contract | `apps/api/test/pending-triggers.int.test.ts` (through `expectContract`), core adopt in `packages/core/test/intake.int.test.ts`, `packages/contracts/src/route-access.test.ts` | — |
| BR-12 | Viewer adopts → 403, no run (role-based case through the real guard) | integration | `apps/api/test/pending-triggers.int.test.ts`, `packages/contracts/src/role-matrix.test.ts` | — |
| BR-13 | Other org, other project, project outside scope, unknown id → 404; permission checked before the lookup | integration | `apps/api/test/pending-triggers.int.test.ts`, `apps/api/test/authz.int.test.ts` (route discovery) | — |
| BR-14 | Already adopted or started → 409; concurrent double press → one 201, one 409, one run | integration | `apps/api/test/pending-triggers.int.test.ts` | — |
| BR-15 | Not-permitted refusal, human comment's refusal, other outcome, pre-change event → 409 (or no id at all) | integration | `apps/api/test/pending-triggers.int.test.ts` | — |
| BR-16 | Router refuses at press time (spawner gone or off, max runs, active run, reconnect) → 409 with reason, still adoptable | integration | `apps/api/test/pending-triggers.int.test.ts` | — |
| BR-17 | Person's command: owner from the provider-user mapping, unchanged | integration | `packages/core/test/intake.int.test.ts`, `packages/core/test/access/run-owner.int.test.ts` | — |
| BR-18 | `pendingTriggerId` non-null for refused+unlinked (held then swept, and immediate); null for not permitted, human refusal, pre-change event; adopting the not-permitted id → 409 | integration, contract | `apps/api/test/pending-triggers.int.test.ts`, `packages/contracts/src/*.test.ts`, `apps/web/src/mocks/msw/contract.test.ts` | — |
| BR-19 | Held row absent from GET ignored, no notice, adopt → 409 | integration | `apps/api/test/pending-triggers.int.test.ts` | — |
| BR-20 | Redelivery and late claim: N13 (a)-(h) and (k) in core, (f) late claim through the worker → run starts, row `started`, original event `run_created` = run's `inbound_event_id`, one notice in total | integration | `packages/core/test/intake.int.test.ts` (describe "pending trigger"), `apps/worker/test/run.activities.int.test.ts` | — |
| BR-21 | One claim by run A, run B (other owner) live at the comment's time (`comment_created_at` inside B's window) → owner of A, `origin_run_id` = A; adopt → presser whatever ran at that time | integration | `packages/core/test/intake.int.test.ts`, `packages/core/test/access/run-owner.int.test.ts` | — |
| BR-22 | "Linked issue with no claim is refused" (replaces the linked-issue group) | integration | `packages/core/test/access/run-owner.int.test.ts`, `packages/core/test/intake.int.test.ts` | — |
| BR-23 | "One run live on the ticket, no claim, refused after the hold" and "single live run in the project, no claim, refused after the hold" | integration | `packages/core/test/access/run-owner.int.test.ts`, `packages/core/test/intake.int.test.ts` | — |
| BR-24 | N13 (i) second claim on a waiting row → refused unlinked, one notice, adoptable; N13 (j) unpermitted single claimer on a waiting row → refused not permitted, no notice, `pendingTriggerId` null | integration | `packages/core/test/intake.int.test.ts` (describe "pending trigger"), `apps/api/test/pending-triggers.int.test.ts` | — |
| BR-25 | N13 (k) refused-unlinked row, late single claim whose owner lacks `run:create` → unchanged, no run, one notice; member adopts → 201 | integration | `packages/core/test/intake.int.test.ts` (describe "pending trigger"), `apps/api/test/pending-triggers.int.test.ts` | — |
| — | N1 Claude PostToolUse matcher `*`; hook prints `agentdesk: posted <base64 JSON list>` only for an id in the result, not in the input, the only id; only ids leave the pod | unit | `plugins/claude-agent/runner/test/claude-hook.test.ts` | — |
| — | N2 Codex hook and OpenCode hook (`session.tool.success` paired with `session.tool.called` by call id) call the same module | unit | `plugins/codex-agent/runner/test/codex-hook.test.ts`, `plugins/opencode-agent/runner/test/opencode-hook.test.ts` | — |
| — | N3 extractor: link and json shapes, `whenKey` gating, flattening, dedupe within a result | unit | `images/runner/test/comment-claims.test.ts` | — |
| — | N4 plugin shapes yield the same id as the plugin's webhook `TicketEvent.commentId` and as its poll `TicketEvent.commentId` for the same comment (fixture webhook payload and fixture poll response with the same comment, mocked client, no network; GitHub never `node_id`, GitLab never the discussion id, on both issue and MR polls; fake-scm link); Trello and Jira declare none. GitHub json shape: a `gh api` comment JSON with `id`, `node_id` and `issue_url` but no `html_url` claims the numeric `id`; an issue JSON (no `issue_url`) claims nothing; with `html_url` also present, link and json give one id (N3 dedupe). Poll responses: GitHub issue poll with `comments.list.json` through the `board.ts` poll; GitLab issue poll with `issue.notes.json` and MR poll `pollChangeRequestEvents` with the inline notes-list body pattern of `code.test.ts` ~351 | unit | `plugins/github-scm/test/code.test.ts`, `plugins/gitlab-scm/test/code.test.ts`, `plugins/fake-scm/test/code.test.ts` | — |
| — | N5 `commentIdShapes` schema: regex source with one capture group, json field + whenKey, invalid shape rejected | unit | `packages/plugin-sdk/test/schemas.test.ts` | — |
| — | N6 `AGENTDESK_COMMENT_ID_SHAPES` is the code plugin's validated JSON, same env on fresh and resume pods, never ticket or comment text | unit | `packages/core/test/kube/job-spec.test.ts` (next to `AGENTDESK_RUNNER_TOOLS` ~441) | — |
| — | N7 parser kind `posted_comments`: valid line parsed; malformed base64, non-array, id over 64 chars, oversized line → no claim; only ids come out | unit | `packages/core/src/kube/log-parser.test.ts` | — |
| — | N8 worker stores claims via `withOrg`; a replayed line is one row; resolves `waiting` and refused-unlinked triggers with those ids | integration | `apps/worker/test/run.activities.int.test.ts` (with the `logging(lines)` gateway helper) | — |
| — | N9 derived trigger kind on DB rows: bot hop, person, adopted | integration | `packages/core/test/intake.int.test.ts`, `apps/worker/test/run.activities.int.test.ts` | — |
| — | N10 sweep refuses when `hold_until <= now()` (DB clock) once; the hold never picks the owner | integration | `packages/core/test/intake.int.test.ts` | — |
| — | N11 migration 0085, RLS on both tables, definer function returns only (org_id, id) | integration | `packages/db/test/migrate.int.test.ts`, `rls.int.test.ts`, `tenant-isolation-catalog.int.test.ts`, `functions.int.test.ts` | — |
| — | N14 claim provenance: org, project and run from the followed run's row; a `posted` line with extra fields stores the followed run's ids only | integration | `apps/worker/test/run.activities.int.test.ts` | — |
| — | N16 the sweep activity is built with the plugin host and provider deps; schedules stay green | unit | `apps/worker/test/activities-wiring.test.ts`, `apps/worker/test/schedules.test.ts` | — |
| — | N17 edited bot comment (G3): redelivered on the poll channel under the same comment id → new event `duplicate_comment`, one pending row, same `hold_until`, at most one run; the same after the row started (no second run); fixture event fed to intake, no provider call | integration | `packages/core/test/intake-side-polling.int.test.ts` | — |
| — | N18 stored shape (G2): bad side, ticket_kind, channel, status, reason without refused, refused without reason, waiting without `hold_until`, comment_id of 0 or 65 chars → rejected; a `TicketEvent` with no `authorId` and no `ticketKind` is stored with nulls; a non-ISO `createdAt` is stored as-is as `comment_created_at` and the insert does not fail | integration | `packages/db/test/pending-triggers.int.test.ts` (pattern of `provider-user-mappings.int.test.ts`), `packages/core/test/intake.int.test.ts` (describe "pending trigger") | — |
| — | N19 missing or ambiguous result (G3): a hook payload with no `tool_response`, an empty result, or a result with two new ids prints no `posted` line; the comment then follows BR-7 (held, refused after the hold, adoptable) | unit, integration | `plugins/claude-agent/runner/test/claude-hook.test.ts`, `plugins/codex-agent/runner/test/codex-hook.test.ts`, `plugins/opencode-agent/runner/test/opencode-hook.test.ts`, `images/runner/test/comment-claims.test.ts`, `packages/core/test/intake.int.test.ts` | — |

The rule ids BR-24 and BR-25 cover the testing area's cases N13 (i), (j) and (k), which that area maps to BR-6, BR-3 and BR-20 (answers.md "Gate AR result": same cases).

N13 cases in `packages/core/test/intake.int.test.ts` describe "pending trigger": (a) waiting row redelivered with no claim → one row, same `hold_until`, still waiting; (b) waiting row, claim stored, redelivered → run starts, row started, one run; (c) refused row redelivered with no claim → refused, one notice in the fake provider's posted list, outcome unchanged; (d) refused row redelivered after exactly one claim → run starts, row started; (e) started or adopted row redelivered → no second run, row unchanged; (g) refused `ignored_owner_not_permitted` row redelivered with exactly one claim → unchanged, no run, no notice; (h) in every redelivery case the new inbound event is `duplicate_comment` and GET ignored has exactly one row for the comment (the original), and in (b) and (d) the original event is `run_created` and is the run's `inbound_event_id`; (i), (j), (k) as in BR-24 and BR-25. (f) is the worker case. The adopt 201 steps of (i) and (k) are also in `apps/api/test/pending-triggers.int.test.ts` through `expectContract`.

Bug fix (rule 9, testing.md §6): the failing test comes first in `packages/core/test/intake.int.test.ts`: "a bot comment while two runs are live starts a run owned by the run that claimed the comment, with origin_run_id = that run". Today it ends `ignored_owner_unlinked` (`packages/core/src/access/run-owner.ts:108-122`, `packages/core/src/intake/process-ticket-event.ts:772-774`). The same case is added at `resolveRunOwner` level in `run-owner.int.test.ts`.

Replaced access tests (sign-off given at gate AR by the decider for Minh): the time-match cases in `run-owner.int.test.ts` (283-435, including 304 and 316), the linked-issue group (444-537), `packages/core/src/access/run-owner-desk-author.int.test.ts` (77-103), and `intake.int.test.ts` "matched by the comment time" (~1653). Each removed case gets a claim-based counterpart at least as strict: no claim refused, two claims refused, other project or org claim ignored, owner without `run:create` refused, ownerless claimer refused, desk-author detection kept, "single live run in the project, no claim, refused after the hold", "one run live on the ticket, no claim, refused after the hold", and the linked-issue group becomes "linked issue with no claim is refused". No access or isolation test is weakened (AGENTS.md › Testing).

Existing local specs that pin the removed rules: `apps/web/e2e/local/rbac-triggers.spec.ts` (BR-53 TC-53.1/53.2, BR-71 TC-71.1/71.2, the BO-1/BO-2/BO-4 group, BR-72) and `apps/web/e2e/local/run-author.spec.ts` (TC-34.1/34.2 via `runBoth`). `.github/workflows/ci.yml` runs no e2e, so nothing fails in CI, but the specs would be wrong. Agent call (below): they are updated in the same PR to the claim rule, with no new local spec: after `postBotComment` / `commentAs` returns the held outcome, the spec inserts the claim row with `pg` (pattern of `run-model.spec.ts` ~202) and polls for the run; refusal cases set `hold_until` to the past with `pg` and poll the ignored list; the BO-1 linked-issue case is replaced (not deleted) by "a PR linked to an issue whose run is live, with no claim, is refused after the hold"; BR-72 seeds a claim then expects not permitted. They are written, not run (the human ruled out local e2e), and the PR lists them as not run. `intake-linked.spec.ts` and `user-mappings.spec.ts` use `ignored_owner_unlinked` for human comments only and stay unchanged.

Worker and time: no new workflow, timer or signal, so no time-skipping or replay test for the hold. The hold is tested by data: tests insert or update the pending row with `hold_until` in the past or future and call the sweep; no injected `Clock`, no sleeps. Agent call (below). Idempotency: redelivery cases give no second row, no new hold, at most one run and at most one notice; the same `posted` line twice gives one claim; resolve twice gives one run; sweep and claim-resolve on the same trigger at once give one outcome (advisory lock `projectId:commentId`, fixed-round concurrency case). Retry: claim stored on a `waiting` row but resolve throws (ticket fetch fails once) → the next sweep resolves it (core int). No test asserts a retry for the accepted limit (a throwing late-claim resolve on a refused row); a later redelivery (N13 (d)) and adopt (BR-11) cover it. Sweep scope: a refused-unlinked row is not refused again and gets no second notice (part of N13 (c)).

Migrations: `migrate.int.test.ts` applies 0085 on existing data; `packages/db/test/applied-migrations.sha256` is unchanged for older migrations (rule 8); cascades: deleting a run removes its claims; deleting the run of an adopted trigger sets `run_id` null. Tests name the tables, never the file number, so if the migration is renumbered at rebase (G1) only `migrate.int.test.ts` and the new line of `applied-migrations.sha256` follow the number. Check constraints and nulls are proved by N18.

Determinism: the hold is moved by `hold_until` data, never sleeps or the wall clock; claim vs webhook vs poll vs sweep is a fixed-round concurrency case; hook overlap uses the existing state-lock test pattern in the hook tests; the owner-by-time guard (BR-21) places `comment_created_at` (text, the raw ISO string) inside another run's live window by data, so a time-based owner pick would fail the case; the edited comment (N17) is fed as fixture data, with no poll timer or provider; ids are seeded in fixtures, never generated UUIDs asserted; a fresh org and project per DB test. The local specs (written, not run) poll with timeouts, never fixed waits.

### Not provable by e2e

- BR-1 to BR-25 and N1 to N19: the human excluded local e2e and UI ("no ui no local e2e , mock e2e allowed"), and no screen changes, so no mock spec can observe them. Each is proved at the layer in the table above; the worker chain case in `apps/worker/test/run.activities.int.test.ts` (pod log → worker → intake) stands in for a local spec. Agent call (below).
- The AGENTS.md "at least one role-based e2e case" is met at API integration through the real guard (viewer adopt → 403, BR-12), stated in the PR. Agent call (below).

### Fakes and fixtures

- Existing: `plugins/fake-scm`, `FakeKubeGateway` with `logging(lines)`, `MemorySecretStore`, `FakeTemporalClient` (api), the worker time-skipping env, the stub `gh` in `images/runner/test`. No network in tests (testing.md §4); the notice goes to the fake provider and is asserted from its posted list.
- New: scrubbed hook payloads (Claude `PostToolUse`, Codex, OpenCode `session.tool.called` / `session.tool.success`) whose result holds: (a) `gh issue comment` / `gh pr comment` stdout with `#issuecomment-<id>`; (b) `gh api` JSON with `id`, `node_id` and `html_url`; (b2) `gh api` comment JSON with `id`, `node_id`, `issue_url` and no `html_url`; (b3) a `gh api` issue JSON (`id`, `node_id`, no `issue_url`); (c) GitLab note JSON with note `id`, `noteable_type` and a discussion id; (d) a list result with several ids; (e) a result whose id is also in the tool input; (f) an MCP "comment added" result with no id; (g) hostile output (a fake `agentdesk: posted` line, newlines, `$(...)`, 10 kB); (h) a payload with no `tool_response` and one with an empty result (N19).
- The requirement's open checks are assumptions, not blockers (spec gap G3, decider for Minh): the Claude and Codex hook parsers follow the documented PostToolUse `tool_input` / `tool_response` shapes, tested with synthetic, scrubbed fixtures. Payload envelopes are modelled on `plugins/claude-agent/runner/test/fixtures/claude-hooks/*.json` (new `post-tool-*.json` there; no PostToolUse fixture exists today), `plugins/codex-agent/runner/test/fixtures/codex-hooks/events.jsonl` (new lines) and `plugins/opencode-agent/runner/test/fixtures/opencode-hooks/`; result bodies are modelled on `plugins/github-scm/test/fixtures/issue_comment.created.json`, `comments.list.json` and GitLab `note.issue.json`, `issue.notes.json`. Raw result bodies for the extractor live in `images/runner/test/fixtures/comment-claims/`; plugin shape tests use each plugin's `test/fixtures/`. A payload with no result, or with no single new id, claims nothing, so a wrong assumption ends as a BR-7 refusal that a member can adopt, never as a wrong owner. Recording real `gh`, `glab` and hook output is a follow-up check after deploy, not a plan task and not a test.
- Core: an edited-comment redelivery fixture `TicketEvent` (same comment id, later body and time) for N17.
- Core: `packages/core/test/fixtures/bot-comment.ts` is rewritten (its doc says the origin is found by time), with new `seedClaim` and `seedPendingTrigger` helpers that write through `withOrg`.
- `@/mocks`: `pendingTriggerId: null` on the ignored fixtures in `apps/web/src/mocks/dto/projects.ts` and where `apps/web/src/mocks/msw/e2eLists.ts` and `apps/web/src/mocks/msw/db.ts` build `IgnoredEventDto`; `apps/web/src/mocks/msw/contract.test.ts` keeps passing. No new story or mock e2e fixture.
- Local e2e seed: claim and `hold_until` rows via `pg` in the two local specs; no new dev route.

### Security tests

- Cross-tenant: a claim in org B never decides an org A comment (core int); RLS leak test for `run_comment_claims` and `pending_triggers` (`rls.int.test.ts`); the definer function returns only (org_id, id).
- Cross-project: a claim by a P2 run never decides a P1 comment (core int).
- Adopt route (`pending-triggers.int.test.ts`): allowed (member, admin, owner); 403 viewer; 404 admin scoped to P1 adopting a P2 trigger; 404 org B id; 404 unknown id; 401 without session; member of a suspended org → 403, no run; permission checked before the lookup (ADR 0104 guard order); args come from the stored row only. `run:create` has no `own` form, so there is no own case (`packages/contracts/src/access.ts`).
- 409 cases (T3): trigger waiting, started or adopted; refused as `ignored_owner_not_permitted`; a human comment's refusal; an event from before the change (no pending row); concurrent double press → one 201, one 409, one run; router refusal at press time → 409 with reason.
- Claim provenance (N14): a hostile `posted` line naming another run, project or org stores the followed run's ids only; it cannot make another tenant's run the owner.
- Not-permitted row: `pendingTriggerId` null in the ignored list; adopting its id → 409.
- Owner lost `run:create` between hops → `ignored_owner_not_permitted`, no notice (BR-3).
- Untrusted text: hostile tool output yields at most the id line, nothing executed, no tool output on stdout (same shape as the claude-hook test ~163); a comment body naming a run id or user changes nothing; a forged second claim → refused (BR-6); stored args reach the run only as args.
- ADR 0110: the posted line holds only base64 JSON of ids; asserted in the hook tests.
- Webhook signatures and terminal attach: not changed, no new test.

### Coverage risks

- core (80/70): the removed clock and linked-issue code drops lines; claim lookup, resolve, sweep step and adopt are covered by the core int cases above.
- worker (68/58) and api (70/60): the N8 chain case and `pending-triggers.int.test.ts`.
- plugins (80/70): if a shape lands in `plugins/*/src/webhook.ts` it is in the `webhooks` sensitive group (90/75); the fixture tests cover every branch.
- Runner hooks (`plugins/*/runner/*.mjs`, `images/runner`) are outside every coverage include: no gate guards N1 to N3, so the hook behaviour tests are the only guard.
- Patch coverage 80% on changed lines; raise `coverage-baseline.json` with `--update` if it rises; never lower a threshold.

## Agent calls

- Agent call: `IgnoredEventDto.pendingTriggerId` is added (architecture: without it the adopt route is unreachable for any client).
- Agent call: the adopt route reuses `RunNowResponse` (`{ runId }`) (architecture: same shape, no duplicate type).
- Agent call: trigger kind is derived, not stored; an adopted run is `trigger_source` `manual` named by its pending trigger (architecture: answers.md T2 asked for no new runs column).
- Agent call: on adopt, the inbound event outcome becomes `run_created`, so it leaves the Ignored list and cannot be adopted twice (architecture and business: matches the business state rule; inbound outcomes are already updated in the org transaction, `process-ticket-event.ts:365`).
- Agent call: no new workflow or signal; the claim writer resolves at once and the existing 30 s outbox sweep closes the race and the hold (architecture: reuses a durable schedule, backend.md forbids `setInterval`).
- Agent call: on a refused-unlinked row, anything but one permitted claim leaves the row unchanged; an unpermitted late claimer keeps it unlinked and adoptable (architecture: a waiting row must still be refused per BR-6 and BO-5; keeping it unlinked lets a member with `run:create` adopt it; accepted at gate AR third ask).
- Agent call: the held inbound event gets the new outcome `pending_owner`, which does not start with `ignored_` (architecture: keeps a held command out of the Ignored list per business; `IgnoredEventDto.outcome` is `z.string()`, web unaffected).
- Agent call: only a parsed command with an enabled command spawner is held (architecture: avoids holding comments that would be ignored anyway).
- Agent call: OpenCode is covered through `session.tool.success` paired with `session.tool.called` (architecture: the event exists in `plugins/opencode-agent/runner/test/fixtures/opencode-hooks/events.jsonl`, which settles that open check).
- Agent call: `fake-scm` declares a link shape for its fake comment URLs (architecture: keeps the fake provider path working, backend.md §1 seams).
- Agent call: GitHub and GitLab (and the fake code plugin for tests) get comment-id declarations; Trello and Jira do not (business: the requirement says "covers GitHub and GitLab first", and Trello and Jira boards never reach the bot-owner path).
- Agent call: the same run reporting the same comment id twice is one claim (business: a hook retry or a resumed session must not turn one run's claim into "two claims").
- Agent call: a claim id must match the plugin's declared id shape; a malformed id or line is dropped (business: pod output is untrusted, AGENTS.md rules 6 and 11).
- Agent call: the adopt route takes no command or args from the caller (business: taking args from the caller would let a person run a different command under the bot comment's id).
- Agent call: adoption goes through the same router guards at press time (business: ADR 0106 "one pipeline", fail closed).
- Agent call: one pipeline and one hold rule for webhook and poll (business: ADR 0106).
- Agent call: no retention for claims and no expiry for stored args (business: none stated).
- Agent call: an adopted run follows the Run now precedent: owner and `triggered_by` the presser, `trigger_source` `manual` (business: ADR 0106 "Spawners").
- Agent call: no audit row for an adoption (business: Run now writes none; the run records owner and presser).
- Agent call: a refused event from before the change is not adoptable (business: no args are stored; guessing them would run a different command).
- Agent call: a held command is not in the Ignored list and cannot be adopted (business: aligned with architecture; the Ignored list filters `ignored_` outcomes, `apps/api/src/runs/runs.service.ts:1126`).
- Agent call: the worker chain case in `apps/worker/test/run.activities.int.test.ts` is the lowest layer that crosses pod log, worker and intake without the stack (testing: the human ruled out local e2e).
- Agent call: the role-based e2e requirement is met at API integration through the real guard (viewer adopt → 403), stated in the PR (testing: no local e2e, and no mock spec can observe the API).
- Agent call: the local specs `rbac-triggers.spec.ts` and `run-author.spec.ts` are updated to the claim rule in the same PR, written and not run, with no new local spec (testing: they pin the removed rules and would be wrong; local e2e is ruled out).
- Agent call: hold timing is moved by `hold_until` data, not an injected `Clock` (testing: the DB clock cannot be faked).
- Agent call: if a pending trigger's `inbound_event_id` has gone null (event deleted), resolve and adopt still start the run, with the run's `inbound_event_id` null and no outcome update (architecture: the column is nullable by G2; nothing else to update).
- Agent call: the poll half of N4 lives in each plugin's `code.test.ts`, reusing the board poll entry point there rather than a new file (testing: the decider named those files).
- Agent call: no new plugin poll test for the edited comment (testing: the plugins' `updated_at` cursor is existing behaviour, `plugins/github-scm/src/board.ts:135-176`, `plugins/gitlab-scm/src/board.ts:66-89`).

## Open questions

None.
