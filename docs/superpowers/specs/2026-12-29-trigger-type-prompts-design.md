<!-- dev-plan: kind=spec id=trigger-type-prompts rev=2 hash=7135371eaf28 source=issue#750 -->
# System prompt per trigger type design

Status: draft. Sensitive paths: migrations. Label `review:sensitive`, high-effort security review.
Source: issue #750

## Summary

Scheduled runs still get the RAM and status lines that #701 removed from ticket runs, and nobody can change that text.
Each trigger type (`command`, `schedule`) gets its own platform prompt. Platform admins see and edit both on the System prompt page, one tab each, with an "Unsaved" mark on a tab with unsaved text.
The built-in Scheduled text becomes one line, without the RAM and status lines. The By command text does not change.
The spawner form shows the prompt that belongs to the chosen trigger, and a scheduled run uses the prompt that was in force when it was created.

## Business rules

Confirmed by the human at planning time.

### Goal

Each trigger type has its own editable platform prompt, and the spawner form shows the one its runs get.

### Actors

| Actor | May do |
| ----- | ------ |
| Platform admin | View, edit, preview, save and restore each prompt (`platform-setting:read`, `platform-setting:update`, platform level) |
| Holder of `rule:read` (project or org owner/admin); "spawner admin" below | See the prompt read-only in the spawner form |
| Member, viewer | No spawner access, so no prompt there |

"Admins" in the requirement means platform admins for editing: the setting is platform-wide.

### Rules

Surface: UI (System prompt page, spawner form, run page, platform audit: where each effect is finally seen).

| Id | Category | Rule |
| -- | -------- | ---- |
| BR-1 | conditional-display | When a platform admin opens System prompt → they can reach one prompt for ticket-command spawners and one for schedule spawners, each named for its spawner type and marked Default or Customized. |
| BR-2 | persistence | When a platform admin saves a valid schedule prompt → they see a success message, and after a reload it shows the saved text marked Customized. |
| BR-3 | state-transition | When a platform admin saves or restores one prompt → the other prompt's text and mark do not change. |
| BR-4 | conditional-display | When a prompt was never saved → the platform admin sees its built-in text. Scheduled: exactly "Repository: {{repository}}. This run was started by a schedule and has no ticket. Work in the checked-out repository.", with no RAM or status line. By command: today's ticket and arguments lines, unchanged. |
| BR-5 | validation | When the schedule prompt is blank, over 8000 characters, lacks `{{repository}}`, or contains `{{ticket_url}}` or `{{user_args}}` → the platform admin cannot save or preview it and sees the reason, naming each missing or not allowed placeholder. |
| BR-6 | validation | When the ticket prompt lacks any of its three placeholders → the platform admin still cannot save it and sees which are missing. |
| BR-7 | persistence | When a schedule spawner starts a run, by its schedule or by Run now → the run's shown prompt is the spawner's own first part followed by the schedule prompt in force at that moment, with the project's repository filled in. |
| BR-8 | persistence | When the schedule prompt is saved or restored after a run was created → that run's prompt does not change, a resume included; only later runs use the new text. |
| BR-9 | persistence | When a ticket comment starts a run → its shown prompt uses the ticket prompt and never the schedule prompt. |
| BR-10 | conditional-display | When a spawner admin writes a custom prompt with the trigger On a schedule → the read-only part shows the schedule prompt in force with the project's repository, matching what a run started then gets. |
| BR-11 | conditional-display | When the spawner admin switches the trigger between By command and On a schedule → the read-only part changes to that type's prompt. |
| BR-12 | conditional-display | When a platform admin views the schedule prompt → the placeholder list offers only `{{repository}}`; the ticket prompt still offers all three. |
| BR-13 | state-transition | When a platform admin confirms Restore default on the schedule prompt → it shows the built-in schedule text marked Default, after a reload too; cancel changes nothing. |
| BR-14 | calculation | When a platform admin previews the schedule prompt → they see it with a sample repository; nothing is saved and no run starts. |
| BR-15 | permission | When anyone who is not a platform admin opens System prompt or calls its requests for either prompt → they are refused and see no prompt text there. |
| BR-16 | side-effect | When a platform admin saves or restores a prompt → the platform audit shows who did it and which prompt, without the text. |
| BR-17 | feedback-state | When the prompt cannot be loaded in the spawner form → the admin sees the existing error with Retry, not a built-in text in its place. |
| BR-18 | feedback-state | When saving the schedule prompt fails → the platform admin sees an error and their text is kept. |
| BR-19 | persistence | When a platform admin edits one prompt, switches to the other tab and comes back without saving → their unsaved text is still there; nothing was saved. |
| BR-20 | conditional-display | When a tab holds unsaved text → the platform admin sees an "unsaved" mark on that tab, also while the other tab is open; the mark goes once the text is saved, the default is restored, or the text is changed back to the one in force. |

### Not observable

- The prompt is chosen by trigger type, never by trigger source. Run now on a schedule spawner uses the schedule prompt (BR-7). "Start as me" has source manual but has a ticket and a command, so it uses the ticket prompt (BR-9).
- Queued runs created before the release keep the old schedule text stored on them (BR-8).

### States

Each prompt is either absent (the built-in default is in force, marked Default) or saved (marked Customized), independently per type. A platform admin's Save moves it to saved or replaces the text; Restore default moves it to absent.

### Limits and validation

| Input | Rule |
| ----- | ---- |
| Either prompt | Not blank; at most 8000 characters |
| Ticket prompt | Requires `{{ticket_url}}`, `{{repository}}` and `{{user_args}}` |
| Schedule prompt | Requires `{{repository}}`; refuses `{{ticket_url}}` and `{{user_args}}`, on save and on preview |
| Any other `{{x}}` | Accepted and kept as literal text |

One reason is shown at a time, in this order: blank, too long, missing, not allowed.

### Edge cases

- Two admins save the same prompt: the last write wins. A race between two first saves resolves as an update.
- Restore when the prompt is already the default: nothing changes and no error shows.
- A failed save keeps the text and the "unsaved" mark.
- Leaving or reloading the page drops unsaved text, as today.
- A spawner form that is already open does not update by itself; it reads the prompt in force when it opens and on every switch of the trigger.
- A project with no usable code connection: the spawner is Paused and starts no run; unchanged.
- The read-only part is shown only for a Custom prompt spawner, as today; a Skill spawner shows none.
- For a schedule spawner the read-only part is the exact text sent, since the repository is its only value. For a command spawner the ticket URL and arguments stay sample values, unknown until someone comments.

### Tenancy and permission

The prompts are platform text with no org or project data. Previews on the System prompt page use sample values. The spawner form fills in only the repository of the user's own project, checked by `rule:read` on that project.

Schedule prompts hold no ticket or comment text. Repository name and spawner text are passed as data, with values on one line.

### Lifecycle, compatibility and side effects

- Created on first save, replaced on save, deleted on restore. No version history.
- A saved ticket prompt stays as it is and is never copied to the schedule prompt.
- New scheduled runs lose the two stale lines on release; runs already created keep their text. An admin can add either line back.
- Each save or restore adds a platform audit entry with the action, the length and which prompt, never the text. Older entries keep their wording.
- The run page shows the final prompt. No ticket comments, status changes or notifications.

### Out of scope

None stated.

## Architecture

Confirmed by the human at planning time.

### Overview

```mermaid
flowchart LR
    subgraph web["apps/web"]
        PAGE["System prompt page"]
        FORM["Spawner form"]
    end
    subgraph api["apps/api"]
        TPL["Prompt templates and previews"]
        RULES["Rule prompt preview, Run now"]
        AUDIT["Platform audit"]
    end
    subgraph worker["apps/worker"]
        TICK["Schedule tick"]
        ACT["Run activity"]
    end
    subgraph core["packages/core"]
        LOAD["loadPromptTemplate(db, triggerType)"]
        FIRE["Ticket intake and spawner firing"]
        RENDER["buildPrompt"]
    end
    PG[("Postgres")]
    POD["Run pod"]

    PAGE -->|"read, save, restore, preview per purpose"| TPL
    PAGE -->|"which prompt changed"| AUDIT
    FORM -->|"triggerType"| RULES
    TPL -->|"one row per purpose"| PG
    RULES --> LOAD
    RULES -->|"Run now"| FIRE
    TICK --> FIRE
    FIRE --> LOAD
    LOAD -->|"saved text, else default"| PG
    FIRE -->|"snapshot on the run"| PG
    PG -->|"runs.prompt_template"| ACT
    ACT --> RENDER
    ACT -->|"PROMPT env data"| POD

    classDef changed fill:#fff3cd,stroke:#b8860b,color:#000
    class PAGE,FORM,TPL,RULES,AUDIT,ACT,LOAD,FIRE,RENDER changed
```

Highlighted parts change. The design adds one more `purpose` value to the existing table and resolves it from the trigger type. This reuses the table, routes, permissions, page queries and run snapshot. Two alternatives were rejected: keying the table and routes by `trigger_type` renames a public value and existing rows for no gain; keeping the schedule text in code and only deleting the two lines does not give a system prompt per trigger type.

**`packages/contracts`** owns purposes, defaults, placeholder sets and validation.

- `ticket-execution` stays the purpose for `command`; `schedule-execution` is added for `schedule`.
- `PROMPT_PURPOSE_BY_TRIGGER: Record<RuleTriggerType, PromptPurpose>` and `DEFAULT_PROMPT_TEMPLATES: Record<PromptPurpose, string>`: a future trigger type does not compile until it has a prompt.
- `DEFAULT_SCHEDULE_PROMPT_TEMPLATE` is exactly `Repository: {{repository}}. This run was started by a schedule and has no ticket. Work in the checked-out repository.` `DEFAULT_TICKET_PROMPT_TEMPLATE` is unchanged. Runs still learn the status command: the Claude and Codex stop hooks remind the agent, and OpenCode has an instructions file (ADR-0108).
- `validateTemplate(purpose, text)` gains the reason `unavailable_placeholders`. `templateProblem(purpose, text)` returns the message that both the web and the API show.
- `PromptTemplateBody` (PUT) checks blank and length only, because the placeholder check needs the row's purpose.

**`packages/db`** owns the widened CHECK.

**`packages/core`** owns lookup and rendering. `loadTicketPromptTemplate` becomes `loadPromptTemplate(db, triggerType)`, which returns the saved text or the default with one lookup on the unique `purpose` key. Ticket intake and the spawner firing store its result in `runs.prompt_template`; the firing calls it inside its transaction. `buildTicketlessPrompt` renders a template it is given.

**`apps/worker`** passes `template: d.promptTemplate ?? DEFAULT_SCHEDULE_PROMPT_TEMPLATE` to the ticketless branch in `run.activities.impl.ts`. A saved change therefore affects later runs only.

**`apps/api`** answers the form preview per trigger type, checks placeholders per purpose and labels audit entries.

**`apps/web`** consumes these; its local copy of the schedule lines is removed.

**Runner, Kubernetes and provider adapters**: no change. The prompt still reaches the pod as env data.

### Data model

Migration: `0106_schedule_prompt_purpose.sql` drops and re-adds `platform_prompt_templates_purpose_check` with both values. 0106 is the next free number today; recheck it at build time, since issue 556 may take it. No backfill: no row means the built-in default.

```mermaid
erDiagram
    platform_prompt_templates |o--o{ runs : "text copied at creation, no foreign key"
```

#### platform_prompt_templates (changed; scope: platform, no org)

| Field | Type | Null | Default | Key / index | Change | Notes |
| ----- | ---- | ---- | ------- | ----------- | ------ | ----- |
| `purpose` | text | no | none | unique (existing) | changed: CHECK allowed `ticket-execution` only | CHECK allows `ticket-execution` and `schedule-execution` |

RLS: unchanged (none; platform data per ADR-0102 and ADR-0111).

`runs.prompt_template` already exists and does not change. No new table, column, index or policy.

### API

No new endpoint; every path and guard stays as it is.

| Method | Path | Who may call it | Request | Response | Contract |
| ------ | ---- | --------------- | ------- | -------- | -------- |
| GET | `/api/projects/:projectId/rules/prompt-preview` | `rule:read` on the project | Query `triggerType=command\|schedule`, default `command` (new) | `PromptPreviewDto` (unchanged) | `rules.promptPreview` |
| GET | `/api/platform/prompt-templates` | `platform-setting:read` | Query `purpose` also accepts `schedule-execution` | Page of `PromptTemplateDto` | `platformPromptTemplates.list` |
| POST | `/api/platform/prompt-templates` | `platform-setting:update` | `{ purpose, template }`; `purpose` also accepts `schedule-execution`, placeholders checked for it | `PromptTemplateDto` | `platformPromptTemplates.create` |
| PUT | `/api/platform/prompt-templates/:templateId` | `platform-setting:update` | `{ template }`. The row is loaded in the transaction (404 when missing), then placeholders are checked for its purpose; failure is 400 with pointer `/template` | `PromptTemplateDto` | `platformPromptTemplates.update` |
| DELETE | `/api/platform/prompt-templates/:templateId` | `platform-setting:update` | Unchanged | Empty | `platformPromptTemplates.remove` |
| POST | `/api/platform/prompt-previews` | `platform-setting:read` | `{ purpose?, template }`, `purpose` defaults to `ticket-execution` (new) | 200, `PromptPreviewResponse` | `platformPromptPreviews.create` |

The two defaults keep a tab opened before the deploy working. The platform audit response gives the purpose as `target.label` for prompt entries; older entries have a null label.

No WebSocket or webhook change.

Naming: `docs/conventions/backend.md` §12 applies; these are the existing paths, kept as they are, including the singular `prompt-preview` under `rules`. The new filter is in the query, and `triggerType` matches `ListRulesQuery.triggerType`.

### Folder structure

Nothing is moved or removed.

```text
packages/contracts/
└── src/
    ├── schemas/
    │   ├── prompt-templates.ts            # M  new purpose, maps, one-line schedule default, validation per purpose
    │   ├── prompt-templates.test.ts       # M  cases per purpose; the RAM and status case is reversed
    │   └── rules.ts                       # M  prompt preview query schema
    ├── routes.ts                          # M  rules.promptPreview query
    └── routes.test.ts                     # M  route cases
```

```text
packages/db/
├── src/
│   └── schema/
│       └── prompt-templates.ts                        # M  CHECK literal
├── migrations/
│   ├── 0106_schedule_prompt_purpose.sql               # A  CHECK change (recheck the number)
│   └── meta/
│       ├── 0106_snapshot.json                         # A  generated
│       └── _journal.json                              # M  generated
└── test/
    └── platform-prompt-templates.int.test.ts          # M  both purposes, unknown refused, ticket row kept through the migration
```

```text
packages/core/
├── src/
│   ├── prompt-template-store.ts           # M  loadPromptTemplate
│   ├── router/
│   │   └── prompt.ts                      # M  ticketless input takes template
│   └── intake/
│       ├── process-ticket-event.ts        # M  uses the new loader
│       └── process-spawner-firing.ts      # M  snapshots the schedule prompt in force
└── test/
    ├── router.test.ts                     # M  ticketless rendering from a given template
    └── intake.int.test.ts                 # M  saved and default schedule snapshot
```

```text
apps/worker/
├── src/
│   └── activities/
│       └── run.activities.impl.ts         # M  renders ticketless runs from the snapshot
└── test/
    └── run.activities.int.test.ts         # M  snapshot, null snapshot, resume
```

```text
apps/api/
├── src/
│   ├── rules/
│   │   ├── rules.controller.ts                    # M  reads triggerType
│   │   └── rules.service.ts                       # M  preview per trigger type
│   ├── prompt-templates/
│   │   └── prompt-templates.service.ts            # M  PUT check per purpose, purpose in the audit payload
│   └── audit/
│       └── platform-audit.service.ts              # M  label for prompt_template rows
└── test/
    ├── rules.int.test.ts                          # M  preview per trigger type, access cases
    ├── platform-prompt-templates.int.test.ts      # M  second purpose
    └── platform-audit.int.test.ts                 # M  label, old rows with none
```

```text
apps/web/
├── src/
│   ├── features/
│   │   ├── desk/
│   │   │   ├── queries.ts                         # M  trigger type in the call and key, cache settings, comment
│   │   │   ├── promptPreview.ts                   # M  takes a trigger type; local schedule text removed
│   │   │   ├── promptPreview.test.tsx             # M  server lines per type, no old text on reopen
│   │   │   └── rules.route.test.tsx               # M  switching When, load error
│   │   └── platform/
│   │       ├── mutations.ts                       # M  preview sends the purpose
│   │       ├── map.ts                             # M  audit sentence names the prompt
│   │       ├── map.test.ts                        # M  same, and old rows
│   │       └── systemPrompt.route.test.tsx        # M  both purposes, unsaved mark
│   ├── app/
│   │   └── routes/
│   │       ├── o.$org.p.$project.desk.spawners.tsx  # M  passes the trigger type
│   │       ├── o.$org.projects.new.$step.tsx        # M  setup wizard asks for command
│   │       └── platform.system-prompt.tsx           # M  tab per type in the URL; one draft and set of hooks per purpose; which tabs are unsaved
│   ├── screens/
│   │   ├── PlatformSystemPrompt.tsx               # M  active type, unsaved mark, validation and placeholders per purpose
│   │   ├── PlatformSystemPrompt.module.css        # M  stack for the banner and cards inside the tab panel
│   │   ├── platformSystemPrompt.stories.tsx       # M  scheduled states, unsaved mark
│   │   ├── platformSystemPrompt.test.tsx          # M  per purpose
│   │   ├── platform.stories.tsx                   # M  audit entries for both prompts and an old one
│   │   └── storyIds.ts                            # M  new stories
│   ├── ds/
│   │   ├── Tabs.tsx                               # M  optional mark per tab
│   │   ├── Tabs.stories.tsx                       # M  a tab with a mark
│   │   └── Tabs.test.tsx                          # M  names with and without a mark
│   ├── components/
│   │   ├── PlaceholderList.tsx                    # M  lists the placeholders of the shown prompt
│   │   ├── PlaceholderList.stories.tsx            # M  schedule list
│   │   ├── PlaceholderList.test.tsx               # M  same
│   │   ├── PromptSystemPart.tsx                   # M  help line names the run type
│   │   ├── PromptSystemPart.stories.tsx           # M  both types
│   │   ├── RuleForm.tsx                           # M  passes the trigger type to the read-only part
│   │   └── RulePrompt.test.tsx                    # M  schedule lines without RAM and status
│   └── mocks/
│       ├── index.ts                               # M  exports the scheduled prompt texts
│       ├── rules.ts                               # M  schedule lines without RAM and status
│       ├── platform/
│       │   └── audit.ts                           # M  rows for the system prompt audit story
│       ├── dto/
│       │   ├── rules.ts                           # M  preview fixture per trigger type
│       │   ├── promptTemplates.ts                 # M  saved schedule template
│       │   └── platform.ts                        # M  audit entries with a prompt label
│       └── msw/
│           ├── handlers.ts                        # M  triggerType in the preview handler
│           ├── promptTemplateScenarios.ts         # M  list filters by purpose, preview per purpose
│           └── contract.test.ts                   # M  same
└── e2e/
    ├── ticket-prompt.ts                           # M  schedule default written out by hand
    ├── mock/
    │   ├── mock.ts                                # M  only if the new scenario needs a helper
    │   ├── spawners.spec.ts                       # M  schedule lines, switching When, load error
    │   └── platform-system-prompt.spec.ts         # M  schedule prompt and unsaved mark cases
    └── local/
        └── platform-system-prompt.spec.ts         # M  saved schedule prompt reaches the form and a Run now run; access; audit
```

```text
docs/
├── adr/
│   ├── 0106-ticket-intake-and-triggers.md         # M  schedule run prompt, Last verified
│   ├── 0111-agents-models-prompts-usage.md        # M  prompts section, Last verified
│   └── 0113-build-ci-and-deployment.md            # M  deploy order, Last verified
└── conventions/
    └── database.md                                # M  line 24: prompt texts, not only the ticket one
```

### Third-party libraries

None. The change uses only libraries already in the repo.

### Services and integrations

| Service | New or existing | How it is used |
| ------- | --------------- | -------------- |
| Postgres | existing | One more row in `platform_prompt_templates`; the snapshot on the run |

### Configuration

No config change.

### Other decisions

- **Workflows and events**: no workflow change, so no replay concern. No event or live update change.
- **Drafts on the System prompt page**: the route holds one draft and one set of save, preview and restore hooks per purpose. TanStack Query applies new hook options to a mutation still in flight, so one shared set could put a save's answer in the other prompt's cache and clear the wrong draft (BR-3). A tab is unsaved when its draft exists and differs from its saved text, or from the built-in default when none is saved. Save and Restore clear that purpose's draft only. Drafts are not stored in the browser or on the server.
- **Form preview cache**: `deskQueries.promptPreview` changes from `staleTime: Infinity` to `staleTime: 0, gcTime: 0`, with the trigger type in its key. `staleTime: 0` alone would show the old lines while refetching and keep them if the refetch fails. With `gcTime: 0` the form shows loading, then the prompt in force, or the error with Retry. The comment above the query is rewritten.
- **Failure**: a DB error in the prompt lookup rolls the firing back, and the activity retry applies.
- **Audit**: `purpose` joins the payload and is returned as `target.label`. The template text is never stored there.
- **Secrets**: no change. Templates must not hold secrets (ADR-0111), and `final_prompt` stays redacted.
- **Sensitive path**: the migration.
- **ADRs**: no new ADR. In the same PR: ADR-0111 (the schedule template can be replaced, placeholders per purpose, defaults, audit payload), ADR-0106 ("built-in schedule template"), ADR-0113 (deploy order) and `docs/conventions/database.md` line 24.
- **Old PoC documents**: `docs/Agent Desk — Architecture (PoC).md` and `docs/Agent Desk — PRD (PoC).md` are outdated and are deleted in the PR that carries this spec and its plan. No work item covers them.
- **ADR and code disagree today**: ADR-0111 and ADR-0106 say a scheduled run uses the prompt stored on it, but the worker ignores that text and renders the constant. WI-4 makes the code do what the ADRs say.

## UI and Storybook

Screens and components this changes:

- **System prompt page** (`/platform/system-prompt`, `screens/PlatformSystemPrompt.tsx`): two tabs, one per trigger type. The URL holds `?type=command|schedule`; a bad or absent value means command. No new route or menu item.
  - Tab strip states: no mark, mark on the open tab, mark on the other tab, both.
  - States per tab: loading, load error with Retry, default, customized, edited, invalid (blank, too long, missing placeholder, placeholder not allowed), saving, save failed, saved, preview none/loading/ready/failed, restore confirm/restoring/failed, restored. The empty state is the default state: nothing saved means the built-in text.
  - The loading skeleton shows one placeholder row on Scheduled and three on By command.
  - The tabs stay visible while a tab loads or fails. No access (403) replaces the whole page, as today.
- **`Tabs`** (`ds/Tabs.tsx`): a tab may carry an optional `mark` text, shown after the label as a `LabelChip` with tone `idle`, with a space between them. `Tabs.module.css` does not change. Tabs without a mark look and read as today (Spawners, Runners).
- **`PlaceholderList`**: only the placeholders of the shown prompt.
- **`PromptSystemPart`** and **`RuleForm`** (spawner form on `/o/$org/p/$project/desk/spawners`): help line and lines per trigger type. States: loading (on every open and every switch of When), error with Retry, ready. Never the built-in text in place of an error. Setup step 4 gets the help line only, for command.
- **Platform audit page**: the sentence only.

The next stories check the scheduled text inside the screen, because the contracts have no schedule purpose yet. In the build, `validateTemplate(purpose, text)` and `templateProblem(purpose, text)` replace that check, with the same messages and order.

Reused as they are: `TabPanel`, `LabelChip`, `RestoreDefaultDialog`, `Field`, `TextArea`, `Banner`, `Toast`. Design tokens only, nothing new. The closest existing screen is the Spawners tabs (`screens/DeskRules.tsx`).

User flows:

- **Edit the scheduled prompt**: System prompt > Scheduled > edit > Preview (optional) > Save > toast, tag Customized.
- **Invalid text**: Save is disabled and the field shows the error. Preview puts focus in the editor and sends nothing.
- **Save failed**: a banner shows and the text is kept. A 400 at `/template` shows under the field.
- **Restore default**: dialog > confirm > toast, tag Default. Cancel changes nothing.
- **Switch tabs with unsaved text**: switching never asks or blocks. Each tab keeps its text while the page is open, and a tab whose text differs from the one in force shows the mark. The mark goes when the text is saved, restored or typed back; it stays after a failed save. Leaving the page drops the text.
- **Spawner form**: changing When swaps the block to that type's lines and keeps the typed prompt. A Skill spawner shows no block.

Copy:

| Where | Text |
| ----- | ---- |
| Tabs | "By command", "Scheduled" |
| Tab list name | "Prompt type" |
| Mark | "Unsaved" |
| Card titles | "Ticket-execution prompt" (kept), "Scheduled-run prompt" |
| By command lead and placeholders text | Kept: "The instructions every new ticket run starts with. Runs already started keep the prompt they were created with." and "Agent Desk fills these in for each run. All three are required." |
| Scheduled lead | "The instructions every new scheduled run starts with, including Run now. Runs already started keep the prompt they were created with." |
| Scheduled placeholders text | "Agent Desk fills this in for each run. It is required." |
| Block help, By command | "Your prompt comes first. These lines always follow it on runs started by a command." |
| Block help, On a schedule | "Your prompt comes first. These lines always follow it on scheduled runs." |
| Missing placeholder, Scheduled | "Missing required placeholders: {{repository}}" |
| Placeholder not allowed | "Not available in scheduled runs: {{ticket_url}}, {{user_args}}. Remove them." It lists only those found, and ends "Remove it." for one. The API's 400 reads the same |
| Audit, label `ticket-execution` | "<actor> updated the system prompt for ticket runs", "<actor> restored the default system prompt for ticket runs" |
| Audit, label `schedule-execution` | "<actor> updated the system prompt for scheduled runs", "<actor> restored the default system prompt for scheduled runs" |
| Audit, no label or an unknown one | Today's sentences |
| Save failed banner | Kept: "Could not save. Nothing was applied." with "Your entries are kept. Try again." |
| Toasts and dialog | Kept: "System prompt saved", "Default prompt restored", and the dialog text |

The audit sentence is chosen by `target.label` in `features/platform/map.ts` and never prints the label. The org audit (`features/audit/describeAction.ts`) and the Action filter labels stay as they are.

Accessibility: `Tabs` keeps its arrow, Home and End keys and its ARIA roles, and focus stays on the tab after a switch. The mark is text inside the tab, so the tab's name reads "Scheduled Unsaved" and does not rely on color. Field errors keep `aria-invalid`, `aria-describedby` and `role="alert"`.

Layout: the tabs sit under the page header and stay fixed while the panel scrolls. One column under 900px, as today.

Stories (each new screen story is listed in `screens/storyIds.ts` `screenStories`):

- **System prompt, By command**: every existing state now has the tabs. The edited, invalid, saving and save failed stories have the mark on the open tab. New: blank, too long, unsaved text on the other tab, unsaved text on both tabs.
- **System prompt, Scheduled**: default, customized, missing placeholder, placeholders not allowed, saving, save failed, saved, preview shown, loading, error. The other states (blank, too long, previewing, preview failed, restore) look the same on both tabs and are drawn on By command only.
- **`Tabs`**: a tab with a mark.
- **`PlaceholderList`**: Scheduled, one row.
- **`PromptSystemPart`**: Scheduled. The existing stories show the By command help line.
- **`RuleForm`** `SchedulePrompt`: shows the one repository line and the scheduled help line. Its story file does not change; the fixture does.
- **Platform audit**: updated and restored entries for both prompts, and one old entry with today's sentence.

Next stories: `apps/web/design/next-stories/trigger-type-prompts/` (in Storybook, each title starts with `Next/trigger-type-prompts/`):

- `Primitives/Tabs#Marked`
- `Screens/System prompt#PlatformSystemPrompt` and its existing states, now with tabs: `#PlatformSystemPromptCustomized`, `#PlatformSystemPromptDirty`, `#PlatformSystemPromptInvalid`, `#PlatformSystemPromptSaving`, `#PlatformSystemPromptSaveFailed`, `#PlatformSystemPromptSaved`, `#PlatformSystemPromptPreview`, `#PlatformSystemPromptPreviewing`, `#PlatformSystemPromptPreviewError`, `#PlatformSystemPromptPreviewInvalid`, `#PlatformSystemPromptLoading`, `#PlatformSystemPromptError`, `#PlatformSystemPromptRestoreConfirm`, `#PlatformSystemPromptRestoreRestoring`, `#PlatformSystemPromptRestoreError`, `#PlatformSystemPromptRestored`; `#PlatformSystemPromptForbidden` has no tabs
- `Screens/System prompt#PlatformSystemPromptBlank`, `#PlatformSystemPromptTooLong`, `#PlatformSystemPromptUnsavedOtherTab`, `#PlatformSystemPromptUnsavedBothTabs`
- `Screens/System prompt#ScheduledPromptDefault`, `#ScheduledPromptCustomized`, `#ScheduledPromptMissing`, `#ScheduledPromptNotAllowed`, `#ScheduledPromptSaving`, `#ScheduledPromptSaveFailed`, `#ScheduledPromptSaved`, `#ScheduledPromptPreview`, `#ScheduledPromptLoading`, `#ScheduledPromptError`
- `Components/PlaceholderList#Scheduled`
- `Components/PromptSystemPart#Scheduled`, and `#Ready`, `#Loading`, `#LoadError`, `#Empty` with the By command help text
- `Components/RuleForm#SchedulePrompt`
- `Screens/Platform#PlatformAuditSystemPrompts`

**Blocker: stories first.** The plan's first task promotes the next stories into `apps/web/src`; before it is done, no task that implements this UI in `apps/web/src/{app,features}` or wires it to data starts. No UI implementation work begins until that is done.

## Testing

Confirmed by the human at planning time.

Files with short names in the table:

- M1: `apps/web/e2e/mock/platform-system-prompt.spec.ts`
- M2: `apps/web/e2e/mock/spawners.spec.ts`
- L1: `apps/web/e2e/local/platform-system-prompt.spec.ts`
- CT: `packages/contracts/src/schemas/prompt-templates.test.ts`
- API: `apps/api/test/platform-prompt-templates.int.test.ts`
- INTAKE: `packages/core/test/intake.int.test.ts`
- WORKER: `apps/worker/test/run.activities.int.test.ts`
- PAGE: `apps/web/src/features/platform/systemPrompt.route.test.tsx`
- FORM: `apps/web/src/features/desk/promptPreview.test.tsx` and `rules.route.test.tsx`

| Rule | Behaviour | Layer | Where the test lives | E2E env |
| ---- | --------- | ----- | -------------------- | ------- |
| BR-1 | One tab per trigger type, each marked Default or Customized | component/story, e2e | PAGE, M1 | mock |
| BR-2 | A saved schedule prompt persists | integration, e2e | API, PAGE, M1 | mock |
| BR-3 | Save or restore leaves the other prompt alone | integration, e2e | API, PAGE, M1 | mock |
| BR-4 | The exact Scheduled default, checked with `toBe`; the existing By command check stays untouched | contract, e2e | CT, M1 | mock |
| BR-5 | Schedule validation: blank; 8000 and 8001 characters; missing `{{repository}}`; missing and not allowed together (missing first); each and both of `{{ticket_url}}` and `{{user_args}}` refused and named; any other `{{x}}` accepted. The same refusals on POST, PUT and preview, saving nothing | contract, integration, e2e | CT, API, M1 | mock |
| BR-6 | The ticket prompt still needs its three placeholders | contract, integration, e2e | CT, API, M1 | mock |
| BR-7 | A scheduled run and a Run now run use the schedule prompt in force | unit, integration, e2e | `packages/core/test/router.test.ts`, INTAKE, WORKER, L1 (Run now) | local |
| BR-8 | A later save does not change a run already created; retry and resume keep the first `final_prompt` | integration, e2e | INTAKE, WORKER, L1 | local |
| BR-9 | A ticket run never uses the schedule prompt | integration, e2e | INTAKE, L1 | local |
| BR-10 | The form shows the schedule prompt in force, also when closed and reopened after a save | integration, component/story, e2e | `apps/api/test/rules.int.test.ts`, FORM, L1 | local |
| BR-11 | Switching the trigger switches the lines | component/story, e2e | FORM, M2 | mock |
| BR-12 | Placeholder list per prompt | component/story, e2e | PAGE, M1 | mock |
| BR-13 | Restore default, and cancel | integration, e2e | API, PAGE, M1 | mock |
| BR-14 | Preview with a sample repository saves nothing | integration, e2e | API, PAGE, M1 | mock |
| BR-15 | Everyone but a platform admin is refused and sees no text | integration, e2e | API, L1 | local |
| BR-16 | The audit payload names the prompt without the text; the label is right for each prompt and null for an old row; the sentence is right for each, updated and restored | integration, unit, e2e | API, `apps/api/test/platform-audit.int.test.ts`, `apps/web/src/features/platform/map.test.ts`, L1 | local |
| BR-17 | A load error shows Retry, not a built-in text | component/story, e2e | FORM, M2 | mock |
| BR-18 | A failed save keeps the text | component/story, e2e | PAGE, M1 | mock |
| BR-19 | Unsaved text survives a tab switch | component/story, e2e | PAGE, M1 | mock |
| BR-20 | The mark appears on edit, per tab, stays on a switch and a failed save, and goes after save, restore or typing the text back. A marked tab reads "Scheduled Unsaved"; an unmarked one keeps its plain name | component/story, e2e | PAGE, `apps/web/src/ds/Tabs.test.tsx`, `Tabs.stories.tsx`, M1 | mock |
| — | The DB accepts one row per purpose (a second of either is 23505), refuses an unknown purpose (23514), and keeps a saved ticket row through the migration (`startPgAt`) | integration | `packages/db/test/platform-prompt-templates.int.test.ts` | — |
| — | The worker renders a ticketless run from its snapshot; a null snapshot gives the built-in schedule default | integration | WORKER | — |
| — | Every trigger type has a purpose and a default that passes its own validation | contract | CT | — |
| — | A caller that sends no `triggerType` or no preview `purpose` gets the ticket behaviour | integration | API, `apps/api/test/rules.int.test.ts` | — |

Tests that must fail first (AGENTS.md rule 9):

- **Stale default**: the schedule default is the repository line only. The case in CT that pins the RAM and status lines is replaced, not kept beside the new one.
- **Snapshot ignored**: a ticketless run seeded with `prompt_template = 'SNAPSHOT {{repository}}'` has that text in PROMPT.
- **Form lines built in the browser**: the schedule preview comes from the server.

Existing assertions that pin the stale lines change with the behaviour: `promptPreview.test.tsx:38`, `spawners.spec.ts:1817` (M2), `platform-system-prompt.spec.ts:344` (L1) and the fixture `apps/web/src/mocks/rules.ts:24`. `prompt-templates.test.ts:107` pins one purpose and gains the second.

All local cases that save a prompt go in L1, including the BR-16 case. The prompt is one global setting, Playwright runs files in parallel, and L1 is already serial and restores the default at the end. No other spec may assert the default schedule text on the shared stack. In L1:

- `finalPrompt` appears after the pod starts, so it is read with `expect.poll`, never a sleep.
- The BR-8 resume case puts `--fake-fail` in the spawner prompt and uses `setAutoResumeMax(0)`.
- Each run uses its own spawner, or the earlier run is final first.

The mark is asserted by the tab's accessible name, never by color; the save case waits for the success message first.

### Not provable by e2e

- The clock-fired half of BR-7: the local stack would wait for a real cron minute. `processSpawnerFiring` with `source: 'schedule'` proves it in INTAKE. Run now goes through the same function, so L1 covers the rest of the path.

### Fakes and fixtures

No new fake. The fake provider, `FakeKubeGateway`, `spawnerHarness()`, MSW, Testcontainers and the fake pod are enough. Fixtures that change:

- `mocks/msw/promptTemplateScenarios.ts`: filters the list by `purpose`, renders the preview per purpose, and gains a scenario with a saved schedule prompt.
- `mocks/dto/promptTemplates.ts`: a schedule row, parsed with `PromptTemplateDto`.
- `mocks/dto/platform.ts`: audit entries with a prompt label. `mocks/platform/audit.ts`: rows for the audit story.
- `mocks/rules.ts` `scheduleSystemLines`: drops the two stale lines.
- `mocks/dto/rules.ts` and the `rules.promptPreview` handler: answer per `triggerType`. `mocks/msw/contract.test.ts` checks this and the template list.
- `apps/web/e2e/ticket-prompt.ts`: the schedule default written out by hand, so e2e does not follow the constant.
- L1 helpers `PURPOSE`, `savedTemplates`, `saveTemplate` and `restoreDefault` take a purpose, and `afterAll` restores both prompts.

### Security tests

- **Platform routes**: with a saved schedule row, every non-platform role gets 403 and no text on every route; signed out gets 401.
- **`rules.promptPreview` with `triggerType=schedule`**: 200 for an org admin, 403 for a member, 401 signed out, 404 for another org's project with no repository name leaked, and 404 on P2 for a project admin of P1. In `apps/api/test/rules.int.test.ts`.
- **Role-based e2e**: BR-15 in L1.
- **Untrusted text**: the repository value stays on one line in a given schedule template (`router.test.ts`).
- **Redaction**: `final_prompt` of a ticketless run whose saved prompt holds the run credential reads `***`.
- RLS, the terminal and webhook signatures are not touched.

### Coverage risks

- No sensitive-path group in `coverage-thresholds.json` covers the changed files, and migration SQL is not measured.
- Branches to watch: the purpose-dependent 400 on PUT, the 404 before it, the null-snapshot fallback and the audit label for old rows. Each has a case above.
- `packages/contracts` is at 100% lines and 87.3% branches in the baseline, so validation needs both purposes for every reason.

## Today and what to build

Confirmed by the human at planning time. Checked against the code at `da99aa8a`.

### Today

| Part of the requirement | Today | What the code does now | Where |
| ----------------------- | ----- | ---------------------- | ----- |
| The schedule prompt has no stale lines | missing | The default still has the RAM and `agentdesk-status` lines, and a test pins them | `packages/contracts/src/schemas/prompt-templates.ts:45-49` |
| The form shows the prompt a schedule run gets | partial | The web fills in its own bundled copy; the API preview knows only the ticket template | `apps/web/src/features/desk/promptPreview.ts:10-12,23`, `apps/api/src/rules/rules.service.ts:289` |
| The form shows the lines for every spawner | partial | Drawn only for a Custom prompt spawner; this stays | `apps/web/src/components/RuleForm.tsx:296,361-363` |
| It is clear which prompt belongs to which spawner type | missing | One label for both types in the form; one section on the admin page | `apps/web/src/components/PromptSystemPart.tsx:42`, `apps/web/src/screens/PlatformSystemPrompt.tsx:218` |
| Admins can see the schedule prompt | missing | The page is fixed to `ticket-execution` | `apps/web/src/app/routes/platform.system-prompt.tsx:22` |
| Admins can edit the schedule prompt | missing | One purpose in the enum, the CHECK and the loader; the table, unique key, routes and audit already work per purpose | `prompt-templates.ts:4`, `packages/db/src/schema/prompt-templates.ts:23`, `packages/core/src/prompt-template-store.ts:13` |
| A schedule run uses the saved prompt | missing | The firing stores the constant, and the worker renders the constant again instead of the stored text | `packages/core/src/intake/process-spawner-firing.ts:231`, `apps/worker/src/activities/run.activities.impl.ts:1680-1682`, `packages/core/src/router/prompt.ts:72` |
| The final prompt of a run is visible | exists | Stored once, redacted, and shown on the run page | `run.activities.impl.ts:1785-1792`, `apps/web/src/components/RunPromptSection.tsx:28` |

### Work items

| Id | Build or change | Today | Where | For |
| -- | --------------- | ----- | ----- | --- |
| WI-1 | Change: purpose `schedule-execution`, map from trigger type to purpose, defaults and placeholder rules per purpose, one-line schedule default, `triggerType` on the form preview, `purpose` on the platform preview | One purpose and one placeholder rule | `packages/contracts` | BR-4, BR-5, BR-6 |
| WI-2 | New: migration that widens the purpose CHECK, plus the schema | `ticket-execution` only | `packages/db` | BR-2 |
| WI-3 | Change: load a prompt by trigger type; the firing stores the prompt in force; the ticketless prompt is built from a passed template | The constant in both places | `packages/core` | BR-7, BR-9 |
| WI-4 | Change: the worker passes the run's stored text for a ticketless run, and the built-in default when it is null | Not passed | `apps/worker` | BR-7, BR-8 |
| WI-5 | Change: form preview per trigger type; placeholder check by the row's purpose on PUT and by the body's purpose on POST and preview; purpose in the audit payload and label | Ticket only, null label | `apps/api` | BR-5, BR-10, BR-14, BR-15, BR-16 |
| WI-6 | Change: System prompt page with one tab per trigger type, placeholders and messages per prompt, the purpose sent on preview, one draft and one set of save, preview and restore hooks per purpose, and the unsaved state | One prompt, one draft | `apps/web` (`platform.system-prompt.tsx`, `PlatformSystemPrompt.tsx`) | BR-1 to BR-6, BR-12, BR-13, BR-14, BR-18, BR-19, BR-20 |
| WI-7 | Change: spawner form lines from the server per trigger type, the new cache settings, help line per type, `scheduleSystemLines()` in `features/desk/promptPreview.ts` removed; the setup wizard's call asks for `command` | Built in the browser | `apps/web` (`features/desk`, `RuleForm.tsx`, `PromptSystemPart.tsx`, `o.$org.projects.new.$step.tsx`) | BR-10, BR-11, BR-17 |
| WI-8 | Change: platform audit sentence per prompt; old rows keep today's | "the system prompt" | `apps/web/src/features/platform/map.ts` | BR-16 |
| WI-9 | Change: mocks, stories, tests and e2e, with the purpose filter and per-purpose checks in the mock store and the platform audit story | One purpose; the mock list ignores the filter | `apps/web/src/mocks`, stories, test files | All rules |
| WI-10 | Change: docs | They describe a fixed schedule template | ADR-0111, ADR-0106, ADR-0113, `docs/conventions/database.md:24` | AGENTS.md ADR rules |
| WI-11 | Change: optional `mark` text per tab in the shared `Tabs`, drawn as a `LabelChip` with tone `idle` and a real space before it; tabs without a mark stay the same | A tab takes only a text label | `apps/web/src/ds/Tabs.tsx` | BR-20 |

### Reuse

- The ticket prompt end to end is the pattern to copy: saved text or default, stored at intake (`process-ticket-event.ts:1056,1084`), read by the worker (`run.activities.impl.ts:1686`). WI-3, WI-4.
- `platform_prompt_templates`, its routes and their `platform-setting` entries (`packages/contracts/src/route-access.ts:184-188`). WI-1, WI-2, WI-5.
- `renderPromptTemplate`, which already renders a text with only `{{repository}}` (`packages/core/src/router/prompt.ts:43`). WI-3.
- Web hooks and cache keys that already take a purpose (`apps/web/src/features/platform/mutations.ts:224,252`, `queries.ts:57`, `keys.ts:20`). WI-6.
- `PlaceholderList`, `RestoreDefaultDialog`, `PromptSystemPart`, their stories, and `promptTemplateScenarios.ts`. WI-6, WI-7, WI-9.
- Migrations that replace a CHECK (`0094_idle_pod_release.sql:1-2`, `0099_transcript_results_and_subagents.sql:14`). WI-2.
- Tests: `platform-prompt-templates.int.test.ts` (API), `intake.int.test.ts:1988-2029`, `platform-system-prompt.spec.ts` (local). WI-9.

### Could break

- **Callers of `validateTemplate` and `PROMPT_PLACEHOLDERS`** (contract bodies, `PlatformSystemPrompt.tsx`, `PlaceholderList.tsx`, the mock preview) all assume the same three placeholders. The purpose becomes a required argument, and tests cover both purposes.
- **An old API pod listing prompts without a purpose filter** would fail to parse a schedule row. The web always sends the filter, and the CHECK is widened before any code writes the new value.
- **Spawners and Runners tabs** share `Tabs`. The mark is optional, and `Tabs.test.tsx` checks that an unmarked tab keeps its plain name.
- **Tests, a fixture and a story that pin today's schedule text**: `prompt-templates.test.ts:98-107`, `router.test.ts:507-530`, `intake.int.test.ts:688`, `promptPreview.test.tsx:43-47`, `RulePrompt.test.tsx:104-107`, `spawners.spec.ts:1817-1831`, `platform-system-prompt.spec.ts:340-345`, `mocks/rules.ts:24-28`, `RuleForm.stories.tsx:322` (through the fixture). WI-9 updates them.
- **Runs without the status line** still learn the status command from the stop hooks or OpenCode's instructions. Nothing replaces the RAM line; ticket runs have worked without it since #701.

### Rollout and setup

Deploy order: migration, then worker (all replicas), then API, then web. ADR-0113 records it.

- **New worker with old API**: safe. The old API's Run now stores its built-in text, and the new worker renders that. Schedule ticks run in the worker and use the new default.
- **Old worker with new API**: a saved schedule prompt would be ignored without an error, so the worker goes first.
- **Old API with new web**: the old route ignores `triggerType` and answers the ticket lines, so the API goes before the web.
- **Worker rolled back after a schedule prompt was saved**: scheduled runs go back to the old built-in text until it is forward again.
- **Runs queued before the deploy** keep the old lines from their snapshot.
- **A browser tab opened before the deploy** shows its bundled schedule text until reload.

No runner image change, environment variable, secret or Helm value. Setup is the migration only.

### Order and size

Promoting the next stories comes first (see the blocker above). It brings in the presentational parts of WI-6, WI-7, WI-9 and WI-11. Then WI-1 and WI-2, then WI-3 to WI-5, then the rest of WI-6 to WI-8, with the rest of WI-9 alongside and WI-10 last. One PR. Recheck the migration number.

### Checked

- Today's renderer, run on a ticketless text: it blanks `{{ticket_url}}` and `{{user_args}}` and keeps an unknown `{{x}}`.
- The installed react-query 5.107.1: with `staleTime: 0` alone, a reopened form first shows the old text and keeps it when the load fails. With `gcTime: 0` it shows loading, then the new text or the error.
- A tab's accessible name in jsdom: without a space between label and mark it is "ScheduledUnsaved"; with one it is "Scheduled Unsaved".
- query-core 5.107.1 `mutationObserver.ts` `setOptions`, read: a pending save does take new options, so each purpose needs its own hooks.

## Agent calls

- Agent call: scheduled runs get their own editable platform prompt (business: the two types already have different fixed texts, so the added line only asks for something new if it means separate prompts on the System prompt setting).
- Agent call: the schedule prompt requires only `{{repository}}` (business: a scheduled run has no ticket or arguments).
- Agent call: a schedule prompt with `{{ticket_url}}` or `{{user_args}}` is refused on save and preview, naming each one (business, architecture: a scheduled run has no value for them and the renderer would leave a blank).
- Agent call: a failed save keeps the "unsaved" mark, and text changed back to the one in force clears it (business: the mark means "differs from what is saved").
- Agent call: new audit entries say which prompt changed, through `purpose` in the payload and `target.label` (business, architecture: two prompts would otherwise give identical entries).
- Agent call: the form's read-only part is the exact text for a schedule spawner and keeps sample values for a command spawner (business: the repository is the only value of a scheduled run; a ticket URL and arguments are unknown until someone comments).
- Agent call: keep `ticket-execution` for `command` and add `schedule-execution` for `schedule` (architecture: no data rewrite and no renamed public value).
- Agent call: `triggerType` defaults to `command` and the preview's `purpose` to `ticket-execution` (architecture: a tab opened before the deploy keeps working).
- Agent call: one draft and one set of save, preview and restore hooks per purpose (architecture: a tab switch during a save could otherwise update the wrong prompt).
- Agent call: the form preview uses `staleTime: 0, gcTime: 0`, with the trigger type in its key (architecture: the form must show the prompt in force, never old cached lines).
- Agent call: the deploy order is recorded in ADR-0113 (architecture: it sits next to the other deploy orders).
- Agent call: no new route or menu item; two tabs with `?type=` in the URL (ui-ux: the same pattern as the Spawners tabs).
- Agent call: each tab keeps its unsaved text while the page is open, and leaving the page drops it (ui-ux: leaving works as today).
- Agent call: the mark is a `LabelChip` with tone `idle` (ui-ux: the same chip as "Unsaved changes" elsewhere).
- Agent call: the tabs stay visible while a tab loads or fails, and a 403 replaces the whole page (ui-ux: the 403 works as today).
- Agent call: tab names "By command" and "Scheduled" (ui-ux: the same as the Spawners tabs).
- Agent call: mark text "Unsaved" (ui-ux: wording for the mark the human asked for; no other reason given).
- Agent call: keep "Ticket-execution prompt" and name the new card "Scheduled-run prompt" (ui-ux: existing copy is not rewritten).
- Agent call: the scheduled lead, the scheduled placeholders text and the two block help lines, as in the Copy table (ui-ux: wording; no other reason given).
- Agent call: the "Not available in scheduled runs" message comes from the shared contracts message (ui-ux: the API's 400 then reads the same).
- Agent call: all local e2e cases that save a prompt go in one spec file (testing: the prompt is one global setting, Playwright runs files in parallel, and that file is already serial).

## Open questions

None.

## E2E requirements

These rules are requirements. Each is what a user can see at the UI (System prompt page, spawner form, run page, platform audit: where each effect is finally seen); the feature is done when every case below passes as an e2e spec. Derived from this spec's business rules and testing plan, not from the code.

### Rules

| Id | Category | Rule | Source |
| -- | -------- | ---- | ------ |
| BR-1 | conditional-display | When a platform admin opens System prompt → they can reach one prompt for ticket-command spawners and one for schedule spawners, each named for its spawner type and marked Default or Customized. | §Business rules > Rules; §UI and Storybook |
| BR-2 | persistence | When a platform admin saves a valid schedule prompt → they see a success message, and after a reload it shows the saved text marked Customized. | §Business rules > Rules; §UI and Storybook (Copy) |
| BR-3 | state-transition | When a platform admin saves or restores one prompt → the other prompt's text and mark do not change. | §Business rules > Rules; §Business rules > States |
| BR-4 | conditional-display | When a prompt was never saved → the platform admin sees its built-in text. Scheduled: exactly "Repository: {{repository}}. This run was started by a schedule and has no ticket. Work in the checked-out repository.", with no RAM or status line. By command: today's ticket and arguments lines, unchanged. | §Business rules > Rules |
| BR-5 | validation | When the schedule prompt is blank, over 8000 characters, lacks `{{repository}}`, or contains `{{ticket_url}}` or `{{user_args}}` → the platform admin cannot save or preview it and sees the reason, naming each missing or not allowed placeholder. | §Business rules > Rules; §Business rules > Limits and validation; §UI and Storybook (Copy) |
| BR-6 | validation | When the ticket prompt lacks any of its three placeholders → the platform admin still cannot save it and sees which are missing. | §Business rules > Rules; §Business rules > Limits and validation |
| BR-7 | persistence | When a schedule spawner starts a run, by its schedule or by Run now → the run's shown prompt is the spawner's own first part followed by the schedule prompt in force at that moment, with the project's repository filled in. | §Business rules > Rules; §Business rules > Not observable |
| BR-8 | persistence | When the schedule prompt is saved or restored after a run was created → that run's prompt does not change, a resume included; only later runs use the new text. | §Business rules > Rules; §Business rules > Not observable |
| BR-9 | persistence | When a ticket comment starts a run → its shown prompt uses the ticket prompt and never the schedule prompt. | §Business rules > Rules; §Business rules > Not observable |
| BR-10 | conditional-display | When a spawner admin writes a custom prompt with the trigger On a schedule → the read-only part shows the schedule prompt in force with the project's repository, matching what a run started then gets. | §Business rules > Rules; §Business rules > Edge cases |
| BR-11 | conditional-display | When the spawner admin switches the trigger between By command and On a schedule → the read-only part changes to that type's prompt. | §Business rules > Rules; §UI and Storybook (User flows, Copy) |
| BR-12 | conditional-display | When a platform admin views the schedule prompt → the placeholder list offers only `{{repository}}`; the ticket prompt still offers all three. | §Business rules > Rules |
| BR-13 | state-transition | When a platform admin confirms Restore default on the schedule prompt → it shows the built-in schedule text marked Default, after a reload too; cancel changes nothing. | §Business rules > Rules; §Business rules > Edge cases |
| BR-14 | calculation | When a platform admin previews the schedule prompt → they see it with a sample repository; nothing is saved and no run starts. | §Business rules > Rules |
| BR-15 | permission | When anyone who is not a platform admin opens System prompt or calls its requests for either prompt → they are refused and see no prompt text there. | §Business rules > Rules; §Business rules > Actors; §Testing > Security tests |
| BR-16 | side-effect | When a platform admin saves or restores a prompt → the platform audit shows who did it and which prompt, without the text. | §Business rules > Rules; §UI and Storybook (Copy) |
| BR-17 | feedback-state | When the prompt cannot be loaded in the spawner form → the admin sees the existing error with Retry, not a built-in text in its place. | §Business rules > Rules; §UI and Storybook |
| BR-18 | feedback-state | When saving the schedule prompt fails → the platform admin sees an error and their text is kept. | §Business rules > Rules; §UI and Storybook (User flows, Copy) |
| BR-19 | persistence | When a platform admin edits one prompt, switches to the other tab and comes back without saving → their unsaved text is still there; nothing was saved. | §Business rules > Rules; §UI and Storybook (User flows) |
| BR-20 | conditional-display | When a tab holds unsaved text → the platform admin sees an "unsaved" mark on that tab, also while the other tab is open; the mark goes once the text is saved, the default is restored, or the text is changed back to the one in force. | §Business rules > Rules; §UI and Storybook (User flows, Accessibility) |

### Test cases

#### BR-1: One prompt per spawner type

| Case | Type | Env | Given | Steps | Expected |
| ---- | ---- | --- | ----- | ----- | -------- |
| TC-1.1 | positive | mock | A platform admin; neither prompt was ever saved | 1. Open System prompt 2. Press the **By command** tab 3. Press the **Scheduled** tab | The tab list "Prompt type" has the tabs "By command" and "Scheduled". By command shows the card "Ticket-execution prompt" marked Default. Scheduled shows the card "Scheduled-run prompt" marked Default |
| TC-1.2 | positive | mock | Only the schedule prompt has saved text | 1. Open System prompt 2. Look at the By command tab 3. Press **Scheduled** | By command is marked Default. Scheduled is marked Customized |
| TC-1.3 | positive | mock | Only the ticket prompt has saved text | 1. Open System prompt 2. Look at the By command tab 3. Press **Scheduled** | By command is marked Customized. Scheduled is marked Default |
| TC-1.4 | positive | mock | Both prompts have saved text | 1. Open System prompt 2. Look at the By command tab 3. Press **Scheduled** | Each tab shows its own saved text and is marked Customized |

#### BR-2: Saved schedule prompt persists

| Case | Type | Env | Given | Steps | Expected |
| ---- | ---- | --- | ----- | ----- | -------- |
| TC-2.1 | positive | mock | a platform admin on System prompt, Scheduled tab, nothing saved | 1. Replace the text with "Scheduled marker A for {{repository}}." 2. Press **Save** 3. Reload the page and open **Scheduled** | After Save the message "System prompt saved" shows. After the reload the editor holds "Scheduled marker A for {{repository}}." and the prompt is marked Customized |
| TC-2.2 | positive | mock | A platform admin; the schedule prompt is saved as "Scheduled marker A for {{repository}}." | 1. Open the Scheduled tab of System prompt and replace the text with "Scheduled marker B for {{repository}}." 2. Press **Save** 3. Reload the page and open **Scheduled** | "System prompt saved" shows. After the reload the editor holds "Scheduled marker B for {{repository}}.", marked Customized |

#### BR-3: Prompts are independent

| Case | Type | Env | Given | Steps | Expected |
| ---- | ---- | --- | ----- | ----- | -------- |
| TC-3.1 | state | mock | Both prompts are Default | 1. On **Scheduled**, replace the text with "Scheduled marker A for {{repository}}." and press **Save** 2. After the success message, press **By command** 3. Reload and look at By command again | By command has the same text as before and is still marked Default, before and after the reload |
| TC-3.2 | state | mock | Both prompts are Default | 1. On **By command**, replace the text with "Ticket marker: {{ticket_url}} {{repository}} {{user_args}}" and press **Save** 2. After the success message, press **Scheduled** | Scheduled shows "Repository: {{repository}}. This run was started by a schedule and has no ticket. Work in the checked-out repository.", marked Default |
| TC-3.3 | state | mock | Ticket prompt saved as "Ticket marker: {{ticket_url}} {{repository}} {{user_args}}", schedule prompt saved as "Scheduled marker A for {{repository}}." | 1. On **Scheduled**, press **Restore default** and confirm 2. Press **By command** | By command still shows "Ticket marker: {{ticket_url}} {{repository}} {{user_args}}", marked Customized |
| TC-3.4 | state | mock | Ticket prompt saved as "Ticket marker: {{ticket_url}} {{repository}} {{user_args}}", schedule prompt saved as "Scheduled marker A for {{repository}}." | 1. On **By command**, press **Restore default** and confirm 2. Press **Scheduled** | Scheduled still shows "Scheduled marker A for {{repository}}.", marked Customized |
| TC-3.5 | state | mock | Both prompts are Default | 1. On **By command**, add " draft" to the text and do not save 2. On **Scheduled**, replace the text with "Scheduled marker A for {{repository}}." and press **Save** 3. After the success message, press **By command** | By command still holds the text ending " draft", its tab still reads "By command Unsaved", and it is still marked Default |

#### BR-4: Built-in text

| Case | Type | Env | Given | Steps | Expected |
| ---- | ---- | --- | ----- | ----- | -------- |
| TC-4.1 | positive | mock | A platform admin; the schedule prompt was never saved | 1. Open System prompt 2. Press **Scheduled** | The editor holds exactly "Repository: {{repository}}. This run was started by a schedule and has no ticket. Work in the checked-out repository.", marked Default. The text has no RAM line and no status (`agentdesk-status`) line |
| TC-4.2 | positive | mock | A platform admin; the ticket prompt was never saved | 1. Open System prompt 2. Look at the By command tab | The editor holds the built-in ticket line and arguments line as before this change, marked Default, containing `{{ticket_url}}`, `{{repository}}` and `{{user_args}}` (see Q1) |

#### BR-5: Schedule prompt validation

| Case | Type | Env | Given | Steps | Expected |
| ---- | ---- | --- | ----- | ----- | -------- |
| TC-5.1 | negative | mock | a platform admin on System prompt, Scheduled tab, nothing saved | 1. Clear the editor 2. Read the field error 3. Press **Preview** | An error on the field says the text is blank (see Q2). **Save** is disabled. Preview puts focus in the editor and shows no preview. After a reload the prompt is still the built-in text, marked Default |
| TC-5.2 | boundary | mock | a platform admin on System prompt, Scheduled tab, nothing saved | 1. Enter "{{repository}}" followed by "a" × 7987 (8001 characters) 2. Read the field error 3. Press **Preview** | An error on the field says the text is too long (see Q2). **Save** is disabled. Preview puts focus in the editor and shows no preview. After a reload the prompt is still the built-in text, marked Default |
| TC-5.3 | boundary | mock | a platform admin on System prompt, Scheduled tab, nothing saved | 1. Enter "{{repository}}" followed by "a" × 7986 (8000 characters) 2. Press **Save** | No field error. "System prompt saved" shows and the prompt is marked Customized |
| TC-5.4 | positive | mock | a platform admin on System prompt, Scheduled tab, nothing saved | 1. Enter "{{repository}}" only 2. Press **Save** | "System prompt saved" shows and the prompt is marked Customized |
| TC-5.5 | negative | mock | a platform admin on System prompt, Scheduled tab, nothing saved | 1. Enter "Run the schedule." 2. Read the field error 3. Press **Preview** | The field shows "Missing required placeholders: {{repository}}". **Save** is disabled. Preview puts focus in the editor and shows no preview. After a reload the prompt is still the built-in text, marked Default |
| TC-5.6 | negative | mock | a platform admin on System prompt, Scheduled tab, nothing saved | 1. Enter "{{repository}} {{ticket_url}}" 2. Read the field error 3. Press **Preview** | The field shows "Not available in scheduled runs: {{ticket_url}}. Remove it.". **Save** is disabled. Preview puts focus in the editor and shows no preview. After a reload the prompt is still the built-in text, marked Default |
| TC-5.7 | negative | mock | a platform admin on System prompt, Scheduled tab, nothing saved | 1. Enter "{{repository}} {{user_args}}" 2. Read the field error 3. Press **Preview** | The field shows "Not available in scheduled runs: {{user_args}}. Remove it.". **Save** is disabled. Preview puts focus in the editor and shows no preview. After a reload the prompt is still the built-in text, marked Default |
| TC-5.8 | negative | mock | a platform admin on System prompt, Scheduled tab, nothing saved | 1. Enter "{{repository}} {{ticket_url}} {{user_args}}" 2. Read the field error 3. Press **Preview** | The field shows "Not available in scheduled runs: {{ticket_url}}, {{user_args}}. Remove them.". **Save** is disabled. Preview puts focus in the editor and shows no preview. After a reload the prompt is still the built-in text, marked Default |
| TC-5.9 | negative | mock | a platform admin on System prompt, Scheduled tab, nothing saved | 1. Enter "{{ticket_url}} {{user_args}}" 2. Read the field error 3. Press **Preview** | The field shows only "Missing required placeholders: {{repository}}"; the not-available message does not show yet. **Save** is disabled. Preview puts focus in the editor and shows no preview. After a reload the prompt is still the built-in text, marked Default |
| TC-5.10 | positive | mock | a platform admin on System prompt, Scheduled tab, nothing saved | 1. Enter "{{repository}} {{branch}}" 2. Press **Preview** 3. Press **Save** | No field error. The preview keeps `{{branch}}` as literal text, and "System prompt saved" shows |

#### BR-6: Ticket prompt placeholders

| Case | Type | Env | Given | Steps | Expected |
| ---- | ---- | --- | ----- | ----- | -------- |
| TC-6.1 | negative | mock | a platform admin on System prompt, By command tab | 1. Replace the text with "{{repository}} {{user_args}}" 2. Read the field error | The error names {{ticket_url}} as missing and neither of the other two. **Save** is disabled |
| TC-6.2 | negative | mock | a platform admin on System prompt, By command tab | 1. Replace the text with "{{ticket_url}} {{user_args}}" 2. Read the field error | The error names {{repository}} as missing and neither of the other two. **Save** is disabled |
| TC-6.3 | negative | mock | a platform admin on System prompt, By command tab | 1. Replace the text with "{{ticket_url}} {{repository}}" 2. Read the field error | The error names {{user_args}} as missing and neither of the other two. **Save** is disabled |
| TC-6.4 | negative | mock | a platform admin on System prompt, By command tab | 1. Replace the text with "Do the work." 2. Read the field error | The error names `{{ticket_url}}`, `{{repository}}` and `{{user_args}}` as missing. **Save** is disabled |
| TC-6.5 | positive | mock | a platform admin on System prompt, By command tab | 1. Replace the text with "Ticket marker: {{ticket_url}} {{repository}} {{user_args}}" 2. Press **Save** | "System prompt saved" shows and the prompt is marked Customized |

#### BR-7: Scheduled run uses the prompt in force

The clock-fired half of this rule is not e2e: the local stack would wait for a real cron minute; proved by integration, `processSpawnerFiring` with `source: 'schedule'` (spec ## Testing). The cases below cover Run now.

| Case | Type | Env | Given | Steps | Expected |
| ---- | ---- | --- | ----- | ----- | -------- |
| TC-7.1 | positive | local | A spawner admin; a project with a usable code connection to repository R; an On a schedule spawner with Custom prompt "Tidy the docs."; the schedule prompt is Default | 1. Press **Run now** on the spawner 2. Open the new run and wait until its prompt shows | The run's prompt is "Tidy the docs." followed by "Repository: R. This run was started by a schedule and has no ticket. Work in the checked-out repository." |
| TC-7.2 | positive | local | A spawner admin; a project with a usable code connection to repository R; an On a schedule spawner with Custom prompt "Tidy the docs."; after the spawner was created a platform admin saved the schedule prompt "Scheduled marker A for {{repository}}." | 1. Press **Run now** on the spawner 2. Open the new run and wait until its prompt shows | The run's prompt is "Tidy the docs." followed by "Scheduled marker A for R.", with no `{{repository}}` left and none of the built-in schedule text |
| TC-7.3 | positive | local | A spawner admin; a project with a usable code connection to repository R; an On a schedule spawner with Custom prompt "Tidy the docs."; a platform admin saved a schedule prompt and then restored the default | 1. Press **Run now** on the spawner 2. Open the new run and wait until its prompt shows | The run's prompt ends with the built-in schedule text naming R, without the earlier saved text |
| TC-7.4 | positive | local | A spawner admin; a project with a usable code connection to repository R; an On a schedule Skill spawner with a chosen skill; a platform admin saved the schedule prompt "Scheduled marker A for {{repository}}." | 1. Press **Run now** on the spawner 2. Open the new run and wait until its prompt shows | The run's prompt starts with the line for that skill (see Q6) and then "Scheduled marker A for R." |

#### BR-8: Existing runs keep their prompt

| Case | Type | Env | Given | Steps | Expected |
| ---- | ---- | --- | ----- | ----- | -------- |
| TC-8.1 | state | local | A spawner admin; a project with a usable code connection to repository R; an On a schedule spawner with Custom prompt "Tidy the docs."; schedule prompt saved as "Scheduled marker A for {{repository}}."; one Run now run has finished and shows its prompt | 1. As platform admin, save the schedule prompt "Scheduled marker B for {{repository}}." 2. Reload the earlier run 3. Press **Run now** again and open the new run | The earlier run still shows marker A. The new run shows marker B |
| TC-8.2 | state | local | A spawner admin; a project with a usable code connection to repository R; an On a schedule spawner with Custom prompt "Tidy the docs."; schedule prompt saved as "Scheduled marker A for {{repository}}."; one Run now run has finished | 1. As platform admin, restore the default schedule prompt 2. Reload the earlier run 3. Press **Run now** again and open the new run | The earlier run still shows marker A. The new run shows the built-in schedule text |
| TC-8.3 | state | local | Schedule prompt saved as "Scheduled marker A for {{repository}}."; automatic resumes of the project set to 0; a run of an On a schedule spawner whose prompt contains `--fake-fail` is paused after failing, and shows its prompt | 1. As platform admin, save the schedule prompt "Scheduled marker B for {{repository}}." 2. Resume the run with its resume control (see Q7) 3. After the run has started again, reload its page | The run still shows marker A and not marker B |

#### BR-9: Comment runs use the ticket prompt

| Case | Type | Env | Given | Steps | Expected |
| ---- | ---- | --- | ----- | ----- | -------- |
| TC-9.1 | positive | local | A project with a By command spawner that has a Custom prompt, and a ticket its commands work on; schedule prompt saved as "Scheduled marker A for {{repository}}."; ticket prompt Default | 1. Post the spawner's command as a comment on the ticket 2. Open the new run and wait until its prompt shows | The prompt has the built-in ticket and arguments lines with the ticket's URL. It contains neither marker A nor "started by a schedule" |
| TC-9.2 | positive | local | A project with a By command spawner that has a Custom prompt, and a ticket its commands work on; schedule prompt saved as "Scheduled marker A for {{repository}}."; ticket prompt saved as "Ticket marker: {{ticket_url}} {{repository}} {{user_args}}" | 1. Post the spawner's command as a comment on the ticket 2. Open the new run and wait until its prompt shows | The prompt has "Ticket marker:" with the ticket URL, repository and arguments filled in. It does not contain marker A |

#### BR-10: Form shows the schedule prompt in force

| Case | Type | Env | Given | Steps | Expected |
| ---- | ---- | --- | ----- | ----- | -------- |
| TC-10.1 | positive | local | A spawner admin on the spawner form of a project with repository R; schedule prompt Default | 1. Open the new spawner form 2. Choose **On a schedule** as the trigger and Custom prompt 3. Read the read-only part | The read-only part shows "Repository: R. This run was started by a schedule and has no ticket. Work in the checked-out repository." and the help "Your prompt comes first. These lines always follow it on scheduled runs." |
| TC-10.2 | positive | local | A spawner admin on the spawner form of a project with repository R; schedule prompt saved as "Scheduled marker A for {{repository}}." | 1. Open the new spawner form 2. Choose **On a schedule** as the trigger and Custom prompt 3. Read the read-only part 4. Save the spawner, press **Run now** and open the run | The read-only part shows "Scheduled marker A for R.". The run's prompt ends with exactly the same text |
| TC-10.3 | state | local | A spawner admin on the spawner form of a project with repository R; schedule prompt saved as "Scheduled marker A for {{repository}}."; the form was opened once, showed marker A and was closed | 1. As platform admin, save the schedule prompt "Scheduled marker B for {{repository}}." 2. Reopen the form for an On a schedule Custom prompt spawner | The read-only part shows marker B for R; marker A is not shown |
| TC-10.4 | state | local | A spawner admin on the spawner form of a project with repository R; schedule prompt saved as "Scheduled marker A for {{repository}}."; the form is open on On a schedule and shows marker A | 1. As platform admin in another session, save the schedule prompt "Scheduled marker B for {{repository}}." 2. In the open form, switch the trigger to **By command** 3. Switch it back to **On a schedule** | The read-only part shows marker B for R |

#### BR-11: Form follows the trigger

| Case | Type | Env | Given | Steps | Expected |
| ---- | ---- | --- | ----- | ----- | -------- |
| TC-11.1 | positive | mock | A spawner admin on the spawner form of a project with repository R; Custom prompt, trigger By command, text "Keep this." typed | 1. Read the read-only part 2. Switch the trigger to **On a schedule** | The part changes from the ticket lines to the one scheduled repository line, and the help changes to "Your prompt comes first. These lines always follow it on scheduled runs.". "Keep this." stays in the prompt field |
| TC-11.2 | positive | mock | A spawner admin on the spawner form of a project with repository R; Custom prompt, trigger On a schedule | 1. Switch the trigger to **By command** | The part shows the ticket and arguments lines and no schedule line. The help reads "Your prompt comes first. These lines always follow it on runs started by a command." |
| TC-11.3 | negative | mock | A spawner admin on the spawner form of a project with repository R; Skill chosen instead of Custom prompt | 1. Switch the trigger to **On a schedule** 2. Switch it back to **By command** | No read-only prompt part shows for either trigger |

#### BR-12: Placeholder list per prompt

| Case | Type | Env | Given | Steps | Expected |
| ---- | ---- | --- | ----- | ----- | -------- |
| TC-12.1 | positive | mock | a platform admin on System prompt | 1. Press **Scheduled** 2. Read the placeholder list | Only `{{repository}}` is listed, with "Agent Desk fills this in for each run. It is required." |
| TC-12.2 | positive | mock | a platform admin on System prompt, Scheduled tab | 1. Press **By command** 2. Read the placeholder list | `{{ticket_url}}`, `{{repository}}` and `{{user_args}}` are listed, with "Agent Desk fills these in for each run. All three are required." |

#### BR-13: Restore default

| Case | Type | Env | Given | Steps | Expected |
| ---- | ---- | --- | ----- | ----- | -------- |
| TC-13.1 | state | mock | A platform admin on the Scheduled tab; schedule prompt saved as "Scheduled marker A for {{repository}}." | 1. Press **Restore default** 2. Confirm in the dialog 3. Reload and open **Scheduled** | "Default prompt restored" shows. The editor holds "Repository: {{repository}}. This run was started by a schedule and has no ticket. Work in the checked-out repository.", marked Default, before and after the reload |
| TC-13.2 | negative | mock | A platform admin on the Scheduled tab; schedule prompt saved as "Scheduled marker A for {{repository}}." | 1. Press **Restore default** 2. Cancel the dialog 3. Reload and open **Scheduled** | The editor holds "Scheduled marker A for {{repository}}.", marked Customized, after cancel and after the reload. No "Default prompt restored" message shows |

#### BR-14: Preview

| Case | Type | Env | Given | Steps | Expected |
| ---- | ---- | --- | ----- | ----- | -------- |
| TC-14.1 | positive | mock | a platform admin on System prompt, Scheduled tab, nothing saved | 1. Press **Preview** | The preview shows the built-in schedule text with a sample repository in place of `{{repository}}` (see Q3). No "System prompt saved" message shows |
| TC-14.2 | positive | mock | a platform admin on System prompt, Scheduled tab, nothing saved | 1. Replace the text with "Scheduled marker A for {{repository}}." 2. Press **Preview** 3. Reload and open **Scheduled** | The preview shows "Scheduled marker A for" a sample repository. After the reload the editor holds the built-in text, marked Default (see Q4 for "no run starts") |

#### BR-15: Platform admins only

| Case | Type | Env | Given | Steps | Expected |
| ---- | ---- | --- | ----- | ----- | -------- |
| TC-15.1 | permission | local | A platform admin has saved both prompts with marker text; signed in as an org owner who is not a platform admin | 1. Open System prompt at `/platform/system-prompt?type=command` 2. Open `/platform/system-prompt?type=schedule` | A refusal (403) replaces the whole page. No tabs, editor or prompt text show |
| TC-15.2 | permission | local | A platform admin has saved both prompts with marker text; signed in as a project admin who is not a platform admin | 1. Open System prompt at `/platform/system-prompt?type=command` 2. Open `/platform/system-prompt?type=schedule` | A refusal (403) replaces the whole page. No tabs, editor or prompt text show |
| TC-15.3 | permission | local | A platform admin has saved both prompts with marker text; signed in as a member | 1. Open System prompt at `/platform/system-prompt?type=command` 2. Open `/platform/system-prompt?type=schedule` | A refusal (403) replaces the whole page. No tabs, editor or prompt text show |
| TC-15.4 | permission | local | A platform admin has saved both prompts with marker text; signed in as a viewer | 1. Open System prompt at `/platform/system-prompt?type=command` 2. Open `/platform/system-prompt?type=schedule` | A refusal (403) replaces the whole page. No tabs, editor or prompt text show |
| TC-15.5 | permission | local | A platform admin has saved both prompts with marker text; signed in as an org owner who is not a platform admin; the saved ids are known | 1. For each of `ticket-execution` and `schedule-execution`, send `GET /api/platform/prompt-templates?purpose=<purpose>` 2. Send `POST /api/platform/prompt-templates` with `purpose` and a valid `template` 3. Send `PUT /api/platform/prompt-templates/<saved id>` with a valid `template` 4. Send `DELETE /api/platform/prompt-templates/<saved id>` 5. Send `POST /api/platform/prompt-previews` with `purpose` and a valid `template` | Every request answers 403 and no response holds prompt text. A platform admin then sees both prompts unchanged |
| TC-15.6 | permission | local | A platform admin has saved both prompts with marker text; signed in as a project admin who is not a platform admin; the saved ids are known | 1. For each of `ticket-execution` and `schedule-execution`, send `GET /api/platform/prompt-templates?purpose=<purpose>` 2. Send `POST /api/platform/prompt-templates` with `purpose` and a valid `template` 3. Send `PUT /api/platform/prompt-templates/<saved id>` with a valid `template` 4. Send `DELETE /api/platform/prompt-templates/<saved id>` 5. Send `POST /api/platform/prompt-previews` with `purpose` and a valid `template` | Every request answers 403 and no response holds prompt text. A platform admin then sees both prompts unchanged |
| TC-15.7 | permission | local | A platform admin has saved both prompts with marker text; signed in as a member; the saved ids are known | 1. For each of `ticket-execution` and `schedule-execution`, send `GET /api/platform/prompt-templates?purpose=<purpose>` 2. Send `POST /api/platform/prompt-templates` with `purpose` and a valid `template` 3. Send `PUT /api/platform/prompt-templates/<saved id>` with a valid `template` 4. Send `DELETE /api/platform/prompt-templates/<saved id>` 5. Send `POST /api/platform/prompt-previews` with `purpose` and a valid `template` | Every request answers 403 and no response holds prompt text. A platform admin then sees both prompts unchanged |
| TC-15.8 | permission | local | A platform admin has saved both prompts with marker text; signed in as a viewer; the saved ids are known | 1. For each of `ticket-execution` and `schedule-execution`, send `GET /api/platform/prompt-templates?purpose=<purpose>` 2. Send `POST /api/platform/prompt-templates` with `purpose` and a valid `template` 3. Send `PUT /api/platform/prompt-templates/<saved id>` with a valid `template` 4. Send `DELETE /api/platform/prompt-templates/<saved id>` 5. Send `POST /api/platform/prompt-previews` with `purpose` and a valid `template` | Every request answers 403 and no response holds prompt text. A platform admin then sees both prompts unchanged |
| TC-15.9 | permission | local | A platform admin has saved both prompts with marker text; signed in as nobody (signed out); the saved ids are known | 1. For each of `ticket-execution` and `schedule-execution`, send `GET /api/platform/prompt-templates?purpose=<purpose>` 2. Send `POST /api/platform/prompt-templates` with `purpose` and a valid `template` 3. Send `PUT /api/platform/prompt-templates/<saved id>` with a valid `template` 4. Send `DELETE /api/platform/prompt-templates/<saved id>` 5. Send `POST /api/platform/prompt-previews` with `purpose` and a valid `template` | Every request answers 401 and no response holds prompt text. A platform admin then sees both prompts unchanged |
| TC-15.10 | permission | local | A platform admin has saved both prompts with marker text; signed in as a platform admin | 1. Open System prompt 2. Press **Scheduled** | Both tabs show their saved text |

#### BR-16: Audit names the prompt

| Case | Type | Env | Given | Steps | Expected |
| ---- | ---- | --- | ----- | ----- | -------- |
| TC-16.1 | positive | local | A platform admin; the ticket prompt is Default | 1. On **By command**, replace the text with "Ticket marker: {{ticket_url}} {{repository}} {{user_args}}" and press **Save** 2. Open the platform audit page | The newest entry reads "<actor> updated the system prompt for ticket runs" with the admin as actor. The entry shows none of the saved text |
| TC-16.2 | positive | local | A platform admin; the ticket prompt is saved as "Ticket marker: {{ticket_url}} {{repository}} {{user_args}}" | 1. On **By command**, press **Restore default** and confirm 2. Open the platform audit page | The newest entry reads "<actor> restored the default system prompt for ticket runs" with the admin as actor. The entry shows none of the prompt text |
| TC-16.3 | positive | local | A platform admin; the scheduled prompt is Default | 1. On **Scheduled**, replace the text with "Scheduled marker A for {{repository}}." and press **Save** 2. Open the platform audit page | The newest entry reads "<actor> updated the system prompt for scheduled runs" with the admin as actor. The entry shows none of the saved text |
| TC-16.4 | positive | local | A platform admin; the scheduled prompt is saved as "Scheduled marker A for {{repository}}." | 1. On **Scheduled**, press **Restore default** and confirm 2. Open the platform audit page | The newest entry reads "<actor> restored the default system prompt for scheduled runs" with the admin as actor. The entry shows none of the prompt text |

#### BR-17: Form load error

| Case | Type | Env | Given | Steps | Expected |
| ---- | ---- | --- | ----- | ----- | -------- |
| TC-17.1 | negative | mock | A spawner admin on the spawner form of a project with repository R; loading the prompt fails | 1. Open the form, choose **On a schedule** and Custom prompt | The read-only part shows the existing error with **Retry** (see Q5). No schedule prompt text shows |
| TC-17.2 | negative | mock | A spawner admin on the spawner form of a project with repository R; loading the prompt fails | 1. Open the form, choose **By command** and Custom prompt | The read-only part shows the existing error with **Retry**. No built-in ticket lines show |
| TC-17.3 | positive | mock | A spawner admin on the spawner form of a project with repository R; loading the prompt fails once and then succeeds; the error with Retry shows | 1. Press **Retry** | The error goes and the prompt in force for the chosen trigger shows |
| TC-17.4 | negative | mock | A spawner admin on the spawner form of a project with repository R; the schedule lines loaded once and the form was closed; loading now fails | 1. Reopen the form on **On a schedule** with Custom prompt | The error with **Retry** shows. The lines seen earlier do not show |

#### BR-18: Failed save keeps the text

| Case | Type | Env | Given | Steps | Expected |
| ---- | ---- | --- | ----- | ----- | -------- |
| TC-18.1 | negative | mock | a platform admin on System prompt, Scheduled tab, nothing saved; saving fails | 1. Replace the text with "Scheduled marker A for {{repository}}." 2. Press **Save** | A banner shows "Could not save. Nothing was applied." with "Your entries are kept. Try again.". The editor still holds "Scheduled marker A for {{repository}}.", the prompt is still marked Default, and no success message shows |
| TC-18.2 | negative | mock | a platform admin on System prompt, Scheduled tab, nothing saved; saving is refused with a 400 for the field `/template` | 1. Replace the text with "Scheduled marker A for {{repository}}." 2. Press **Save** | The reason shows under the field and the editor still holds "Scheduled marker A for {{repository}}." |
| TC-18.3 | positive | mock | a platform admin on System prompt, Scheduled tab, nothing saved; the first save fails and the next succeeds | 1. Replace the text with "Scheduled marker A for {{repository}}." 2. Press **Save** 3. After the error, press **Save** again | "System prompt saved" shows. The editor holds "Scheduled marker A for {{repository}}.", marked Customized |

#### BR-19: Unsaved text survives a tab switch

| Case | Type | Env | Given | Steps | Expected |
| ---- | ---- | --- | ----- | ----- | -------- |
| TC-19.1 | positive | mock | a platform admin on System prompt, Scheduled tab, nothing saved | 1. Replace the text with "Scheduled marker A for {{repository}}." 2. Press **By command** 3. Press **Scheduled** 4. Reload and open **Scheduled** | Switching asks nothing. Back on Scheduled the editor holds "Scheduled marker A for {{repository}}.". No success message shows. After the reload it holds the built-in text, marked Default |
| TC-19.2 | positive | mock | A platform admin on the By command tab; nothing saved | 1. Add " draft" to the text 2. Press **Scheduled** 3. Press **By command** | The editor still ends with " draft", and the prompt is still marked Default |
| TC-19.3 | positive | mock | A platform admin on System prompt; nothing saved | 1. Add " one" to the By command text 2. Press **Scheduled** and add " two" to its text 3. Press **By command**, then **Scheduled** | Each tab holds only its own addition |

#### BR-20: Unsaved mark

| Case | Type | Env | Given | Steps | Expected |
| ---- | ---- | --- | ----- | ----- | -------- |
| TC-20.1 | negative | mock | a platform admin on System prompt; nothing edited | 1. Press **Scheduled**, then **By command** | The tabs are named exactly "By command" and "Scheduled"; no "Unsaved" mark shows |
| TC-20.2 | positive | mock | a platform admin on System prompt, Scheduled tab, nothing saved | 1. Type " x" at the end of the text 2. Press **By command** | The tab reads "Scheduled Unsaved" on Scheduled and still does after the switch. "By command" has no mark |
| TC-20.3 | positive | mock | a platform admin on System prompt, By command tab; nothing saved | 1. Type " x" at the end of the text 2. Press **Scheduled** | The tab reads "By command Unsaved" also while Scheduled is open. "Scheduled" has no mark |
| TC-20.4 | positive | mock | a platform admin on System prompt; nothing saved | 1. Edit the By command text 2. Press **Scheduled** and edit its text | The tabs read "By command Unsaved" and "Scheduled Unsaved" |
| TC-20.5 | state | mock | a platform admin on System prompt, Scheduled tab, nothing saved; the tab reads "Scheduled Unsaved" after entering "Scheduled marker A for {{repository}}." | 1. Press **Save** 2. Wait for "System prompt saved" | The tab is named "Scheduled" with no mark |
| TC-20.6 | state | mock | A platform admin on the Scheduled tab; schedule prompt saved as "Scheduled marker A for {{repository}}."; the text has an unsaved edit | 1. Press **Restore default** and confirm | The mark goes and the editor holds the built-in schedule text |
| TC-20.7 | state | mock | a platform admin on System prompt, Scheduled tab, nothing saved | 1. Type " x" at the end of the text 2. Delete those two characters | The mark appears after typing and goes once the text equals the built-in text |
| TC-20.8 | state | mock | A platform admin on the Scheduled tab; schedule prompt saved as "Scheduled marker A for {{repository}}." | 1. Type " x" at the end of the text 2. Delete those two characters | The mark appears after typing and goes once the text equals the saved text |
| TC-20.9 | negative | mock | a platform admin on System prompt, Scheduled tab, nothing saved; saving fails | 1. Replace the text with "Scheduled marker A for {{repository}}." 2. Press **Save** 3. Press **By command** | After the failed save the tab still reads "Scheduled Unsaved", also from By command |

### Open questions

- Q1 (BR-4, TC-4.2): the spec and ADR-0111 do not quote the built-in ticket text. Until answered, the case asserts the ticket line and arguments line with the three placeholders, marked Default.
- Q2 (BR-5, TC-5.1, TC-5.2): no source states the messages for a blank or too long prompt. Until answered, the cases assert a field error with that meaning and a disabled Save.
- Q3 (BR-14, TC-14.1, TC-14.2): no source states the sample repository value. Until answered, the cases assert that `{{repository}}` is replaced by some value.
- Q4 (BR-14, TC-14.2): "no run starts" cannot be shown in env mock, the env "## Testing" gives this rule. Until answered, the case asserts only that nothing is saved.
- Q5 (BR-17, TC-17.1 to TC-17.4): the spec calls it "the existing error with Retry" without its wording. Until answered, the cases assert an error with a Retry control.
- Q6 (BR-7, TC-7.4): no source states the wording of the skill line. Until answered, the case asserts that the first part names the skill.
- Q7 (BR-8, TC-8.3): no source read here states the label of the control that resumes a run. Until answered, the case uses the run page's resume control.
