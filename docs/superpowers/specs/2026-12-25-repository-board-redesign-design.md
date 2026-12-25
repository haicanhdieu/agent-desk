<!-- dev-plan: kind=spec id=repository-board-redesign rev=2 hash=29ee461c128a source=issue#688 -->
# Repository and board redesign design

Status: draft. Sensitive paths: webhooks (side of a delivery), migrations and RLS (`poll_cursors` backfill per org), run Job/runner (runs can now start from repository issues).
Source: issue #688

## Summary

The Repository and board page describes its two sides wrongly and shows one shared connection as if it had two settings.
Repository and board become two independent blocks, each with its own trigger mode, interval, status, fixes and one Edit pane.
A command on a repository issue starts a run, also when the board is somewhere else or not set.

## Business rules

### Goal

A command on a repository issue, a pull or merge request or a board ticket starts a run, and a person can see on one page whether each side works and fix it there.

### Concepts

| Concept | Meaning |
| ------- | ------- |
| Repository | Stores the skills, code and tools agents use to run a job. Every run starts from a checkout of it. Required. |
| Board | Where a person or an agent describes the job. Optional. |
| Command | A comment such as `/code-build`, on the repository or on the board. |
| Trigger mode | How Agent Desk notices new comments: Webhook or Polling. Each side has its own mode and interval. |

### Side rule

| Id | Comment on | Belongs to |
| -- | ---------- | ---------- |
| BR-1 | A ticket on the board | Board |
| BR-2 | A pull or merge request in the repository | Repository |
| BR-3 | An issue in the repository, the board somewhere else or not set | Repository |
| BR-4 | An issue in the repository, the board being that same repository | Board |

The side decides the trigger mode that applies, where the ticket is read and where the run's result is posted.

### Rules

| Id | Category | Rule |
| -- | -------- | ---- |
| BR-5 | edge | When one comment reaches Agent Desk by both sides or both channels, at most one run starts. |
| BR-6 | happy-path | When a person who may start runs comments a command on a repository issue (board elsewhere or not set), a run starts and its owner notice, status comments and result are posted on that issue. This replaces BR-35 and TC-35.1 of [multi-provider projects](2026-12-04-multi-provider-projects-design.md). |
| BR-7 | permission | The checks on a comment's author (trusted, matched member, `run:create`) are the same on every side. |
| BR-8 | edge | When the repository's plugin cannot read issues (no board part), a repository issue command is recorded as `ignored_target`. |
| BR-9 | state-transition | When a person changes one side's trigger mode, interval or choice, the other side's mode, interval and polling position do not change, also on one shared connection. |
| BR-10 | compatibility | Existing projects keep their modes and intervals. A project on one connection that polls misses no comment and starts no run twice at the upgrade. |
| BR-11 | conditional-display | The page shows Repository (required) and Board (optional) as two blocks, each with its choice, plugin, account, connection health, trigger mode, last comment or checks and its own problems with the fix next to them (or who can fix them). |
| BR-12 | conditional-display | The label of a block's trigger mode follows the side rule: "issue and pull request comments", or only "pull request comments" for the repository when the board is that same repository. "Pull request" or "merge request" comes from the plugin. |
| BR-13 | conditional-display | On a shared connection, a connection problem (reconnect, not installed) shows once, on Repository. Trigger mode shows on both blocks. |
| BR-14 | conditional-display | The status line shows the first state of the "States" table that applies. The page, the side menu mark and the Runs banner use the same decision. |
| BR-15 | happy-path | Each side has one Edit pane with one Save that stores the choice and the trigger mode together, or nothing. The page keeps the saved values until Save succeeds. |
| BR-16 | validation | A new connection in the pane empties the choice. If it cannot use Webhook, Polling is picked and the reason shows next to Webhook. |
| BR-17 | conditional-display | The old-webhook note shows only before a Save that leaves a webhook behind. If the other side still uses it, the note says to keep it. |
| BR-18 | happy-path | "Remove from project" replaces Clear and asks to confirm; the confirm says what stops and that the connection stays. |
| BR-19 | edge | A change or removal refused because runs are in progress shows the count and "View runs in progress". |
| BR-20 | conditional-display | "Webhook set up" is never shown as working before a comment arrives. |
| BR-21 | permission | A person who may only view sees the page without Edit or fix buttons. |

### States

The status line shows the first row that applies, in this order.

| State | Status line | On the block |
| ----- | ----------- | ------------ |
| Nothing connected | Not set up yet. Connect a plugin first. | Open Connections |
| No repository | Runs can't start. Choose a repository. | Choose repository |
| No board | (no warning) | "Optional. Choose one if jobs are described somewhere else, like Jira or Trello." Choose board |
| Repository needs reconnect | Runs can't start. Reconnect {provider}. | "{provider} no longer accepts this connection." Reconnect |
| Board needs reconnect | Tickets aren't picked up. Reconnect {provider}. Comments in the repository still work. | The same, on Board |
| Plugin not installed | As needs reconnect, with "{provider} is unavailable." | "{provider} is not installed on this deployment. Ask your operator to add it back." |
| Webhook chosen, not set up | Commands on the {board or repository} may not arrive. | Set up webhook; Use Polling, every 10 min |
| Nobody matched to a member | Nobody at {provider} is matched yet. | Match people |
| Polling paused | Commands on the {side} are delayed. Polling starts again by itself. | "Paused: {provider} is limiting requests. Checks start again at {time}." |
| Last check failed | As polling paused | "The last check failed. Agent Desk tries again in {time}." Check now |
| Webhook, no comment yet | Ready. Waiting for the first comment on the {side}. | "No comment yet. Write one to test it." |
| Polling, first check not done | Ready. First check within {interval}. | Check now |
| All good | Working. New comments reach Agent Desk. | Last comment, or last and next check |

Also: loading, page load error with Retry and request ID, list loading / failed / empty in the pane, Save failed (the choice is kept), refused while runs are in progress, view-only, runner setup warning on top, phone width.

### Limits and validation

Poll interval as today (5, 10, 15 or 30 minutes). The pane's list shows search when it has more than 8 items. No new input elsewhere.

### Tenancy and permission

No permission or role changes. All reads and writes stay scoped to the session's org and the path project.

| Surface | Permission | Level | Tenant data |
| ------- | ---------- | ----- | ----------- |
| Page `.../desk/agent` | `agent:read` and `connection:read` | project | project connection, modes, poll state |
| `GET /api/projects/:projectId/connection` | `project:read` | project | project connection, modes, poll state |
| Edit, Remove from project (`PATCH /api/projects/:projectId`) | `project:update` | project | project row, `poll_cursors` |
| Webhook setup | `connection:create` | project | webhook configuration, SecretStore secret |
| Check now (`POST /api/projects/:projectId/connection/poll`) | `run:create` | project | `poll_cursors` |
| Matched people | `connection-user-mapping:read` | project | provider-user mappings |

The permission of each route is the one `routeAccess` names today; step 3 and step 4 must not change it.

### Lifecycle, compatibility and side effects

- Behaviour change: commands on repository issues that are ignored today start runs. It goes in the release notes.
- API clients that send only `triggerMode` for a project on one connection change only the board after step 3.
- Two sides polling one repository make two list requests per check instead of one.
- Rollback of step 3: revert the code. The dropped check can come back only after both sides of each shared project have equal modes again.

### Out of scope

New providers, more than one board per project, how credentials are stored, who may start a run.

## Architecture

### Overview

```mermaid
flowchart LR
    HOOK["webhook intake (apps/api)"] --> SIDE["side rule (packages/core/src/intake)"]
    POLL["poll activity, per side (apps/worker)"] --> SIDE
    SIDE --> INTAKE["processTicketEvent (packages/core)"]
    INTAKE --> READ["getTicket or getChangeRequest (plugins)"]
    INTAKE --> DB[("projects, runs, poll_cursors")]
    WEB["Repository and board page (apps/web)"] --> API["projects API (apps/api)"]
    API --> DB
```

One pure function in `packages/core/src/intake/` returns a comment's side. Webhook intake and the poll both use it, before the delivery is recorded, so the mode check and the stored side agree. The board-to-code retry, today only for pull requests, also covers issues. A repository issue is read through the repository plugin's board part (`getTicket` with the repository path); the owner notice, pending triggers and run status comments post on it. `/reply` and the runs-per-ticket limit match on `runs.ticket_side`, plus `board` rows of older pull request runs on a shared connection.

### Data model

Migration: a new one in `packages/db` (step 3). Drop `projects_one_trigger_per_connection_check`. For projects with one connection for both sides on Polling, add or update the `code` row of `poll_cursors` to start at the board row's `since` (time only, not the etag), looping per org as migration `0065` does because the table forces row-level security. The previous code runs on the new schema because it reads only the board's cursor for these projects. RLS: unchanged.

### API

| Method | Path | Who may call it | Change |
| ------ | ---- | --------------- | ------ |
| `PATCH` | `/api/projects/:projectId` | `project:update` | `triggerMode` changes only the board, `codeTriggerMode` only the repository; different values on a shared connection are accepted; each side moving to Webhook is checked, with the error on its field |
| `GET` | `/api/projects/:projectId/connection` | `project:read` | `code` is returned whenever a repository is set; last comment and last check count only from the current choice on |
| `POST` | `/api/projects/:projectId/connection/poll` | `run:create` | optional `side`; without it, as today. The side is part of the manual poll's workflow ID |

Webhook routes and their signature checks are unchanged.

### Folder structure

```text
packages/core/src/intake/          # A side rule; M process-ticket-event, pending-trigger, route-reply
packages/plugin-sdk/src/plugins.ts # M optional `issues` on CodePart.pollChangeRequestEvents
plugins/{github-scm,gitlab-scm,fake-scm}/src/  # M polled ticket kind, issue polling
apps/worker/src/activities/        # M poll per side, run status comments on issues
apps/api/src/projects/             # M sides are independent, Check now per side
packages/db/migrations/            # A drop the shared-mode check, backfill code cursors
apps/web/src/{screens,components}/ # M A the new page and Edit pane
```

### Third-party libraries

None new.

### Services and integrations

No new service. Providers are asked for repository issues as well as change requests when polling.

### Configuration

No config change.

### Other decisions

- The plugin contract gets a minor version (`issues?: boolean` on `CodePart.pollChangeRequestEvents`), with its version tests and [ADR 0105](../../adr/0105-provider-plugins-and-connections.md).
- [ADR 0106](../../adr/0106-ticket-intake-and-triggers.md) changes with steps 2 and 3: trigger mode per side, board-to-code retry, repository issues, resume.

## UI and Storybook

Screens and components this changes: the Repository and board page (`screens/DeskAgent.tsx`, new `screens/RepositoryBoard.tsx`), new `components/SideBlock.tsx` and `components/SideEditPane.tsx`, `components/SidePicker.tsx` (search), `components/TriggerModeSetting.tsx` (two visible choices with help), `components/DisconnectDialog.tsx` (Remove from project), copy in `mocks/connection.ts`.

User flows:

1. Edit a side: Edit opens the pane; pick connection, repository or board and trigger mode; Save; the pane closes and the block shows the new values.
2. Fix a problem: the button on the block (Reconnect, Set up webhook, Use Polling, Match people, Check now, Choose, Open Connections).
3. Remove: Edit, Remove from project, confirm.

Copy: as in the States table and the next stories. The design brief and clickable prototype linked on the issue show layout and wording; where they differ from the issue, the issue wins.

Next stories: `apps/web/design/next-stories/repository-board-redesign/`: `Screens/RepositoryBoard` (every state, wide and phone), `Components/SideBlock`, `Components/SideEditPane`.

**Blocker: stories first.** The plan's promote task moves the next stories into `apps/web/src`; before it is done, no task that wires this UI to data starts.

## Testing

| Rule | Behaviour | Layer | Where the test lives | E2E env |
| ---- | --------- | ----- | -------------------- | ------- |
| BR-1 | Board ticket comment runs on the board side | unit, int | `packages/core/src/intake/`, `packages/core/test/intake.int.test.ts` | — |
| BR-2 | Change request comment runs on the repository side, by webhook and polling | unit, int | core intake, `apps/worker/test/poll.int.test.ts` | — |
| BR-3 | Repository issue, board elsewhere or none | e2e | `apps/web/e2e/local/mixed-project.spec.ts` | local |
| BR-4 | Repository issue, board on that repository, belongs to Board | unit, int | core intake | — |
| BR-5 | One comment, one run, both sides polling one repository | int, e2e | `poll.int.test.ts`, `apps/web/e2e/local/trigger-mode.spec.ts` | local |
| BR-6 | Result posted on the repository issue | e2e | `mixed-project.spec.ts` | local |
| BR-7 | Untrusted or unmatched author starts nothing on a repository issue | int | `intake.int.test.ts` | — |
| BR-8 | Plugin without a board part records `ignored_target` | int | `intake.int.test.ts` | — |
| BR-9 | Changing one side leaves the other | api int, e2e | `apps/api/test/projects.int.test.ts`, `trigger-mode.spec.ts` | local |
| BR-10 | Upgrade misses nothing and runs nothing twice | db int, worker int | `packages/db/test/migrate.int.test.ts`, `poll.int.test.ts` | — |
| BR-11 | Two blocks with their status | story, e2e | next stories, `apps/web/e2e/mock/project-connections.spec.ts` | mock |
| BR-12 | Trigger label follows the side rule | unit, story | `apps/web/src/features/projects/map.test.ts` | — |
| BR-13 | Shared connection problem shows once | unit, story | `map.test.ts` | — |
| BR-14 | First problem wins, same on page, menu and Runs | unit, e2e | `map.test.ts`, mock spec | mock |
| BR-15 | One Save, all or nothing | api int, e2e | `projects.int.test.ts`, mock spec | mock |
| BR-16 | New connection picks Polling with the reason | component, e2e | `SideEditPane` test, mock spec | mock |
| BR-17 | Old-webhook note only when left behind | unit, e2e | `map.test.ts`, mock spec | mock |
| BR-18 | Remove from project asks to confirm | e2e | mock spec | mock |
| BR-19 | Refusal shows the runs link | e2e | mock spec | mock |
| BR-20 | No "working" before the first comment | unit, story | `map.test.ts` | — |
| BR-21 | View-only roles see no Edit or fix buttons; the API answers 403 | api int, e2e | `projects.int.test.ts`, `apps/web/e2e/local/` role case | local |

Each new or changed route and query is also tested for denied (403), out of scope (404), cross-tenant and project scope.

### Not provable by e2e

The upgrade (BR-10): it needs a database at the previous schema; the db and worker integration tests prove it.

### Fakes and fixtures

The fake plugin gains issue polling (step 2). UI states come from `@/mocks` fixtures.

### Security tests

Cross-tenant and cross-project denial for the poll route's `side`; a repository issue comment from an untrusted or unmatched author starts nothing; the migration backfill touches only its own org's rows.

### Coverage risks

The new page code is covered by component tests and stories added with step 4; the sensitive intake changes by the integration tests above.

## Agent calls

- Agent call: the new page is drawn as new components beside `ConnectionPanel`, so promoting the stories keeps today's page building; step 5 removes the old panel (plan: each step leaves main working).
- Agent call: the remove confirm extends `DisconnectDialog` with a `remove` mode (architecture: reuse the existing dialog).
- Agent call: a problem that names "the board" in the status line names "the repository" when it is the repository's (business: the issue's wording is for the board only).

## Open questions

- Is the side rule right when the board is the same repository (issues follow Board, pull requests follow Repository)? The spec follows the issue's table; the human may change it before step 2.
- GitLab: each project has its own webhook signing token but a connection stores one. Step 3 checks whether two GitLab projects on one connection can both use Webhook, and if not, says so next to Webhook in the pane.
- The issue says the page needs `agent:read` and `connection:read`, but the route it reads, `GET /api/projects/:projectId/connection`, asks for `project:read` today (`packages/contracts/src/route-access.ts`). This spec changes no permission; the human decides whether that difference is wanted.
