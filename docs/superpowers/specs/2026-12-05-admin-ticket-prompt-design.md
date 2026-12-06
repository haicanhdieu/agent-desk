<!-- dev-plan: kind=spec id=admin-ticket-prompt rev=3 hash=85987b589400 source=issue#406 -->
# Admin ticket-execution prompt design

Status: draft. Sensitive paths: run Job/runner (the prompt path into the run Job), migrations (0058), auth (platform guard and new platform permissions).
Source: issue #406

## Summary

The instructions every ticket run starts with are fixed in code. Platform admins get a System prompt page (Platform Admin) to view, edit, preview, save and restore the global template of that fixed "system part". The template keeps three required placeholders (`{{ticket_url}}`, `{{repository}}`, `{{user_args}}`) that Agent Desk fills in per run. Installations that never customize it behave as today; each run keeps the prompt rendered when it was created.

## Business rules

Confirmed by the human at planning time.

### Goal

Platform admins edit the global template of the fixed "system part" of every run prompt; the defaults stay unchanged for installations that do not customize it.

### Actors

| Actor | May do |
| ----- | ------ |
| Platform admin | View, edit, preview, save and restore the template (permissions `platform-setting:read`, `platform-setting:update`). |
| Tenant roles (org admin, member, viewer, project roles) | Nothing on this setting; they get 403 and the forbidden page. |

### Rules

Surface: UI (Platform Admin > System Prompt; it is the outermost surface the change reaches, and runs only show its effect through the run's final prompt).

| Id | Category | Rule |
| -- | -------- | ---- |
| BR-1 | permission | When a non-platform-admin opens the System Prompt page or calls its routes (read, preview, save, restore), they get a forbidden page or 403 and see no template text. |
| BR-2 | conditional-display | When a platform admin opens Platform Admin, they see a "System Prompt" entry → it opens a page with a multiline editor. |
| BR-3 | persistence | When no custom template was ever saved, the platform admin sees the built-in default text in the editor and the page marks it as the default. |
| BR-4 | persistence | When a platform admin saves a valid template, they see a success message → after a reload the editor shows the saved text, no longer marked as the default. |
| BR-5 | validation | When the editor text lacks `{{ticket_url}}`, `{{repository}}` or `{{user_args}}`, the platform admin cannot save it → an error names each missing placeholder and nothing is saved. |
| BR-6 | validation | When the text is blank or over 8000 characters, the platform admin cannot save it → an error is shown and the saved template stays unchanged. |
| BR-7 | feedback-state | When a save fails (server error), the platform admin sees an error message and their editor text is kept. |
| BR-8 | conditional-display | While the template loads, the page shows a loading state. If loading fails, it shows an error state with a retry control. |
| BR-9 | conditional-display | The page lists the three placeholders with their meaning (ticket_url: URL of the issue or pull request; repository: full repository name; user_args: text after the slash command) → an "insert" control on each adds it at the cursor in the editor. |
| BR-10 | calculation | When a platform admin clicks Preview, they see the current editor text rendered with fixed sample values for the three placeholders → the template is not saved (a reload shows the old text) and no run is created. |
| BR-11 | validation | When the editor text is invalid and the admin clicks Preview, they see the same validation error and no preview. |
| BR-12 | state-transition | When a platform admin clicks Restore default, they see a confirmation → on confirm the editor shows the built-in default and it is marked as default, after a reload too. On cancel nothing changes. When the default is already in force, Restore default is enabled and confirming changes nothing and shows no error. |
| BR-13 | state-transition | When the built-in default text is restored, it contains the ticket-reading, report-back, memory-limit, cleanup and `agentdesk-status done` / `needs_input` instructions in full. |
| BR-14 | persistence | When a run is created after a save, its shown final prompt uses the saved template with that run's real ticket URL, repository and user args (issue and pull request alike). With no saved template it uses the default. |
| BR-15 | persistence | When a template is saved or restored while a run is in progress or queued, that run's prompt (including after a retry or resume) is unchanged. Only later runs use the new text. |
| BR-16 | calculation | When the user args contain `{{ticket_url}}` or other braces, or span several lines, the run prompt shows them literally on one line and they are not expanded again. |
| BR-17 | feedback-state | When a run is created without a ticket URL or repository, the run fails with a visible error before the agent starts, and no partial prompt is sent. |

### Not observable

The platform audit entry of each save and restore (visible on the existing Platform audit page). The single global record and single-pass rendering: their effects are covered by BR-14 and BR-16. Run rendering internals are not observable except through the run's shown final prompt.

### States

- The template is either saved or absent; absent means the built-in default.
- Allowed moves: absent to saved (Save), saved to saved (Save), saved to absent (Restore default, after confirmation). Forbidden: Save with a missing required placeholder.
- The template in force when a run is created is the one that run uses for its whole life (retry and resume included).
- Agent call: the template is the fixed system part that today follows a custom-prompt rule's text (the five system lines). The rule's own part (the skill line or the custom prompt text) stays first and untouched, because the three placeholders carry no rule text and a whole-prompt template would drop the rule (business: follows the 2026-11-13 rule-custom-prompt structure).
- Agent call: skill rules also get the template after their first line; their old line "report on the ticket as the skill instructs" becomes the template's "report back on the ticket" (business: one fixed system part for every run).
- A skill run keeps its first line `Use the skill "X" on <issue|pull request> <ref> in <repo>.` exactly as today, then the template (human answer T2). A custom-prompt rule keeps its prompt text first, then the template.
- Agent call: the default template names the CLI generically ("the code host's command-line client, e.g. gh") with no `{{cli}}` placeholder (human answer T1; business: no cli placeholder is allowed and rule 3 forbids provider names in code).

### Limits and validation

- Template text: required, non-blank, each of `{{ticket_url}}`, `{{repository}}`, `{{user_args}}` at least once, exact spelling.
- Agent call: maximum 8000 characters (business: the existing rule prompt cap is 4000 and the template is the larger part; architecture: also caps the env var and DB row).
- Placeholders with other names are plain text; unknown `{{x}}` tokens stay literal (Agent call: no extra rule, not requested).
- Preview takes the editor text; the sample values are fixed by the system (`ticket_url` like `https://github.com/acme/widgets/issues/7`, `repository` `acme/widgets`, `user_args` sample text).
- Placeholder values are inserted literally in one pass; a value that contains `{{ticket_url}}` or `{{` is not expanded again. `user_args` is still collapsed to one line.

### Edge cases

- Empty user args give an empty value and remain valid.
- `ticket_url` or `repository` missing at run start: the run fails before the agent starts with a visible error and no partial prompt (Agent call: no fallback to `#ref`; business: an incomplete prompt must never start an agent).
- Two admins save at once: last write wins, both saves audited (Agent call: no version check, not requested). A validation failure (BR-5, BR-6, BR-11) is 400 with a pointer to `/template`. Tenant roles get 403 on every route below, before any lookup.
- Restore default stays enabled even when the default is already in force (human answer: keep as drawn). Restoring then changes nothing and shows no error and no success message. A restore whose DELETE returns 404 (the default is already in place, including when another admin restored first) changes nothing, shows no error, and the page refreshes silently to the default. A second DELETE of the same template is 404 because the item is gone.
- Two admins save for the first time at once: one creates (201), the other gets a conflict (409) and the page re-saves as an update, so last write wins. After that every save is an update and never a 409.
- Preview with an invalid template shows the same validation error; nothing is saved.
- Template saved after a run is queued: that run is unaffected.
- Issue and pull-request tickets are both supported; the ticket reference line becomes the URL.

### Tenancy and permission

The setting is platform-wide, not tenant data, with no org or project scope. Read and write need the platform permission, checked before anything else; a tenant user gets 403. The run reads the template server-side, never from a request body. Preview and rendering never read tenant data (sample values only). `user_args` (ticket comment text) is the only untrusted value; it is inserted as data, on one line, never into shell, k8s specs or SQL. The admin template is trusted by role but is still passed to the run as data (env var). Names `ticket_url`, `repository`, `user_args` are provider-neutral; UI copy says "issue or pull request URL".

### Lifecycle, compatibility and side effects

- Created on the first Save and replaced on later Saves; deleted on Restore. Every save and restore is written to the platform audit log (who, when, action; Agent call: log the action and length, not the text, to keep the log small). No version history.
- No saved row gives today's text for custom-prompt rules; a skill rule's last system line changes slightly (see States); the ticket "#7" ref line becomes the URL. Existing runs and their `final_prompt` are unchanged.
- No effect on tickets. The org rules form's read-only system-part preview renders the active template with preview values (Agent call: otherwise that preview would show text no run uses). This supersedes the 2026-11-13 rule-custom-prompt statement that users cannot edit the system part, for platform admins.

### Out of scope

Organization-, project-, repository- or agent-specific prompt overrides; editing model/provider settings; changing the ticket execution lifecycle or the status-reporting mechanism.

## Architecture

Confirmed by the human at planning time.

### Overview

```mermaid
flowchart LR
    WEB["System prompt page (apps/web)"] -->|"list/create/update/delete, previews"| API["platform controller and service (apps/api)"]
    API -->|"read/write row, audit"| PG[("Postgres: platform_prompt_templates, platform_audit_log")]
    INTAKE["intake process-ticket-event (packages/core)"] -->|"read template, snapshot"| PG
    INTAKE -->|"runs.prompt_template"| PG
    WORKER["startRun activity (apps/worker)"] -->|"read run snapshot"| PG
    WORKER -->|"rendered prompt as env data"| JOB["run Job (Kubernetes)"]
    CORE["renderPromptTemplate (packages/core)"] --- WORKER
    CORE --- API
    CONTRACTS["default text, placeholders, validateTemplate, routes, permissions (packages/contracts)"] --- WEB
    CONTRACTS --- API
    classDef new fill:#cfe8cf
    classDef changed fill:#f6e7b4
    class WEB,PG,CONTRACTS new
    class API,INTAKE,WORKER,CORE changed
```

Layers: contracts (built-in default text and placeholder list as constants, template schema, pure `validateTemplate`, routes, permissions) -> db (table) -> core (`renderPromptTemplate`, `buildPrompt` change, intake snapshot; core and web import the contracts constants) -> api (platform controller/service), worker (start activity), web (platform feature) (AGENTS.md rule 2). Today `packages/core/src/router/prompt.ts` `buildPrompt` builds the prompt in the worker `startRun` activity on every attempt including resume, and `final_prompt` (redacted) is recorded once; the org rules form reads `promptSystemLines` through `RulesService.promptPreview`. `runs.ticket_url` is nullable. Only one `insert(runs)` exists (core intake/process-ticket-event.ts).

### Data model

Migration: one new migration (0058) adds the table and the column; no backfill.

```mermaid
erDiagram
    PLATFORM_PROMPT_TEMPLATES {
        uuid id PK
        text purpose "unique"
        text template
    }
    RUNS {
        text prompt_template "new column, nullable"
    }
    PLATFORM_AUDIT_LOG }o--|| PLATFORM_PROMPT_TEMPLATES : "records changes of (targetType prompt_template, targetId = id)"
    RUNS }o--|| PLATFORM_PROMPT_TEMPLATES : "snapshot of the ticket-execution template at intake"
```

#### platform_prompt_templates (new; scope: platform, no org)

| Field | Type | Null | Default | Key / index | Change | Notes |
| ----- | ---- | ---- | ------- | ----------- | ------ | ----- |
| id | uuid | no | gen_random_uuid() | primary key | added | real id used in the item routes |
| purpose | text | no | none | unique; check in ('ticket-execution') | added | exactly one global template per purpose, enforced by the table; today one value |
| template | text | no | none | none | added | at most 8000 chars |
| updated_at | timestamp | no | now | none | added | set from Clock on write |
| updated_by | reference to the acting platform admin | no | none | none | added | |

A row exists only while the prompt is customized; no row means the built-in default. RLS: none (no org_id, no RLS), like platform data such as `platform_org_allocations` (ADR-0044); the app role gets SELECT/INSERT/UPDATE/DELETE. Org code reads it only through worker/intake/rules preview, never through an org-supplied key. Agent call: table `platform_prompt_templates` with a UUID id and a unique `purpose` instead of a key/value table (architecture: the item needs a real id, and the unique purpose enforces one global template per the requirement scope).

#### runs (changed; scope: org)

| Field | Type | Null | Default | Key / index | Change | Notes |
| ----- | ---- | ---- | ------- | ----------- | ------ | ----- |
| prompt_template | text | yes | null | none | added | template snapshot taken at intake; null (runs queued before the migration) means the built-in default |

RLS: unchanged.

### API

| Method | Path | Who may call it | Request | Response | Contract |
| ------ | ---- | --------------- | ------- | -------- | -------- |
| GET | /api/platform/prompt-templates?purpose=ticket-execution | `platform-setting:read` | `PageQuery` plus `purpose` filter | 200 page of PromptTemplateDto; 0 items = default in force, 1 = customized | PromptTemplateDto |
| POST | /api/platform/prompt-templates | `platform-setting:update` | `{purpose, template}` | 201 PromptTemplateDto; 400 problem+json invalid (required placeholders, 1..8000 chars, pointer `/template`); 409 when a template for that purpose exists (the web then updates) | PromptTemplateDto |
| PUT | /api/platform/prompt-templates/:templateId | `platform-setting:update` | `{template}` | 200 PromptTemplateDto; 400 invalid (pointer `/template`); 404 unknown id; last write wins | PromptTemplateDto |
| DELETE | /api/platform/prompt-templates/:templateId | `platform-setting:update` | none | 204, no body (restores the built-in default); 404 unknown id (a second DELETE is 404) | empty |
| POST | /api/platform/prompt-previews | `platform-setting:read` | `{purpose, template}` | 200 `{text}`: rendered with sample values; same template schema so the same 400; stores nothing, starts no run (200, not 201, since nothing is created) | PromptPreviewResponse |

PromptTemplateDto is `{id, purpose, template, updatedAt, updatedBy}` (updatedBy-name optional). `purpose` is a value in the query or body, never a path segment; ids are real UUIDs. Agent calls (architecture, with the REST convention followed): plural collection `prompt-templates` with an id segment and a query filter, no fixed name in any path; create is POST with 201; a repeated create for the same purpose is 409; item routes use methods, not verbs; DELETE is 204 and the item is then gone (404 on repeat); validation failure is 400 with a `/template` pointer (a Zod body failure); the preview is a noun collection `prompt-previews` at top level because it depends on no stored item. Non-admin gets 403 before any id lookup (a random id on PUT or DELETE is 403, not 404).

Every route has a `routeAccess` entry and runs through `checkTenantAccess` (platform branch). New route groups `platformPromptTemplates` (keys list, create, update, remove) and `platformPromptPreviews` (key create) in routes.ts, with one `routeAccess` entry each and a comment naming the key on each Nest handler; the template schema (required placeholders, 1..8000 chars) lives in the contracts body schema and `validateTemplate`, used by the API for the authoritative check and by the web for live UX only. The built-in default text and the placeholder list (name, meaning, sample) are constants in `packages/contracts`, so no endpoint serves defaults. Org `GET rules prompt-preview` keeps its route and now renders the active template with preview values (org members already see the system part today). No WebSocket or webhook change.

### Third-party libraries

| Library | New or existing | Used for | Approval |
| ------- | --------------- | -------- | -------- |
| Zod, Drizzle, NestJS | existing | schemas, table, controller | existing |

The web editor is a plain textarea from the design system; no new library.

### Services and integrations

| Service | New or existing | How it is used |
| ------- | --------------- | -------------- |
| Postgres | existing | new table and column only; no Temporal or k8s API change |

### Configuration

No config change (no env var). The 8000-character cap is a code constant.

### Other decisions

- Permissions `platform-setting:read|update` are added in `packages/contracts/src/access.ts` plus the new migration; platform audit actions `system_prompt.updated` and `system_prompt.restored` (payload: action and length, never the body), with targetType `prompt_template` and targetId = the row id.
- Worker: `startRun` renders `run.promptTemplate ?? DEFAULT` with real values (ticket URL from the run row, repository from repoPath). A missing or empty ticket URL throws `ApplicationFailure.nonRetryable` before any Job exists (Agent call: no new failure code). Resume reuses the run's snapshot, so in-progress runs never change. No workflow or signal change; rendering is inside the activity, so deterministic.
- Render is a single pass (one regex replace with a function replacer); values are never re-scanned; `ticket_url`, `repository` and `user_args` are collapsed to one line with the existing `oneLine`. The prompt still reaches the Job only as env data through `buildRunJob`; no ticket or args text goes into shell or k8s specs (rule 6).
- Secrets: none stored by design; the editor warns not to put secrets in the template (it is stored in Postgres). `final_prompt` is still redacted.
- Errors: validation failures are 400 problem+json with the `/template` pointer, not 422 (Agent call: a Zod body failure is 400 per backend.md §4, which reserves 422 for a semantically invalid reference).
- Last write wins; no `version` column and no 409 stale check; 409 exists only for a duplicate create of the same purpose (Agent call: not requested; both saves audited).
- Permission names stay `platform-setting:read|update` although the resource is now prompt templates (Agent call: kept per the human; renaming to `platform-prompt-template:*` is cheap in access.ts).
- No SSE change; the web refetches via TanStack Query. Scale: one small row read per intake and per rules preview.
- Sensitive paths: run Job/runner prompt path, migration, auth (platform guard); needs `review:sensitive`. ADR needed: yes (the platform_prompt_templates exception to org_id/RLS, snapshot at intake); update `docs/conventions/database.md` §2 and the note in the 2026-11-13 rule-custom-prompt spec.
- Provider neutrality: no provider names in tables, types or routes; the default template text stays provider-neutral.

## UI and Storybook

Screens and components this changes:

- New route `/platform/system-prompt` (file `apps/web/src/app/routes/platform.system-prompt.tsx`) under the existing `/platform` layout, whose `beforeLoad` already 403s non-admins. Chrome `{mode:'standard', scope:'platform', item:'platformSystemPrompt'}`: add the key to `features/chrome/routeChrome.ts`, a "System prompt" item in `platformMenu` (`features/chrome/nav.ts`), between Capacity and Audit log, and the platform fixtures in `mocks/shellMenus.tsx`. Agent call: the menu icon is any existing `Icon` name not taken by Capacity, picked at build time, no new icon (ui-ux: no new asset).
- New screen `screens/PlatformSystemPrompt.tsx` (props and callbacks only), modelled on `screens/PlatformCapacity.tsx`.
- New components `components/PlaceholderList.tsx` (the three placeholders with meaning, sample value, "present"/"missing" status and an Insert button; controlled) and `components/RestoreDefaultDialog.tsx` (on `Dialog`), each with a story and a test. No shared component changes. Reused: `PageHeader`, `SettingsSection`, `Banner`, `Button`, `Dialog`, `Skeleton`, `Toast`/`ToastRegion`, `Field`.
- Agent call: the editor is the ds `TextArea` (mono, many rows), not `CodeEditor`, because `CodeEditor` has no ref or caret access and Insert-at-cursor needs it (ui-ux: no new dependency).
- Screen states: loading (Skeleton editor), error (Banner with Retry and requestId), forbidden ("You don't have access"), default (tag "Default"), customized, dirty, invalid (missing placeholders), saving, save failed, preview shown, preview error, previewing (button busy). Empty is not applicable because the editor always holds at least the default. Restore dialog: open, restoring, error.

User flows:

- Happy: open the page; the list call returns 0 items (the editor shows the contracts default text, tagged "Default") or 1 item (its `template`, tagged "Customized"); edit; Insert a placeholder; Preview; Save; toast "System prompt saved".
- Preview: renders the editor text with sample values via the API; saves nothing.
- Restore default: enabled in the default state too, as drawn on the approved boards. The button opens a confirm Dialog; on Confirm while customized the web sends DELETE of the template, the list is refetched (now empty) and the editor shows the default with toast "Default prompt restored"; on Confirm in the default state (empty list, nothing to delete) the dialog just closes, nothing changes, and no error or success message shows; a DELETE that returns 404 (already the default) refreshes the list silently with no error. Cancel closes. Agent call: Restore persists immediately because the confirmation step only fits a destructive saved action.
- Failures: missing placeholder disables Save and the error names the missing ones; a 400 problem+json with pointer `/template` (the only status mapped to a field error, also for preview) shows the same field error; a 409 on create (another admin saved first) shows the save Banner "Could not save. Nothing was applied." with the text kept, and the screen refetches the list so the next Save is an update; any other failure shows a form Banner; a 5xx on save shows the Banner with entries kept; preview failure shows an inline error under the preview with the editor untouched; load failure shows the error state with Retry.
- Agent call: no leave-page unsaved-changes guard (not requested). Preview is rendered by the API (ui-ux: literal insertion matches runtime exactly). Save, Restore and Preview are disabled while any is in flight. Queries in `features/platform/queries.ts` (list key by purpose via `platformKeys`, starting `['platform', ...]`), mutations in `mutations.ts`. Save sends POST `/api/platform/prompt-templates` with `{purpose, template}` (201) when the list is empty and PUT `/api/platform/prompt-templates/:templateId` with `{template}` (200) when it has one (Agent call: if the list holds more than one item, which the unique purpose should prevent, the screen uses the first); the query cache is set from the response and the list key invalidated. Restore sends DELETE `/:templateId` (204) then refetches. Preview sends POST `/api/platform/prompt-previews` with `{purpose, template}` (200 `{text}`) and writes no cache. The placeholder list and default text come from contracts constants, not the API. The web route stays `/platform/system-prompt`.

Copy (Agent call: follows existing Platform page style):

- Title "System prompt"; section "Ticket-execution prompt": "The instructions every new ticket run starts with. Runs already started keep the prompt they were created with."; section "Placeholders": "Agent Desk fills these in for each run. All three are required."
- Meanings: `{{ticket_url}}` "URL of the issue or pull request" (sample https://github.com/acme/app/issues/42); `{{repository}}` "Repository full name" (sample acme/app); `{{user_args}}` "Text after the slash command" (sample "fix the flaky login test").
- Buttons: "Insert", "Preview", "Save", "Restore default". Error: "Missing required placeholders: {{ticket_url}}, {{user_args}}". Dialog: title "Restore the default prompt?", body "Your custom prompt is replaced by the built-in one. This applies to new runs.", buttons "Restore default" / "Cancel". Toasts: "System prompt saved", "Default prompt restored". Banner: "Could not save. Nothing was applied." / "Your entries are kept. Try again."
- Accessibility: editor labelled "System prompt template"; Insert buttons labelled "Insert {{ticket_url}}"; the error linked by `aria-describedby` with `aria-invalid` on the editor; focus returns to the editor after Insert and to the Restore button after the dialog closes; the dialog traps focus; status is text ("present"/"missing"), not color alone. Text is rendered as text; the preview is in a `<pre>`.
- Layout: fits the window, header fixed, body scrolls; wide: editor left, Placeholders and Preview stacked right; narrow: single column in that order. Role-based UI: platform admins see the full page; everyone else gets `PlatformForbidden`; UI only, the API is the authority. Tokens only, CSS Modules.

Prototype (approved by the human, no changes requested): `design/prototype/project/PlatformSystemPrompt.dc.html`, `design/prototype/project/PlatformSystemPromptCustomized.dc.html`, `design/prototype/project/PlatformSystemPromptDirty.dc.html`, `design/prototype/project/PlatformSystemPromptInvalid.dc.html`, `design/prototype/project/PlatformSystemPromptSaving.dc.html`, `design/prototype/project/PlatformSystemPromptSaveFailed.dc.html`, `design/prototype/project/PlatformSystemPromptSaved.dc.html`, `design/prototype/project/PlatformSystemPromptPreviewing.dc.html`, `design/prototype/project/PlatformSystemPromptPreview.dc.html`, `design/prototype/project/PlatformSystemPromptPreviewError.dc.html`, `design/prototype/project/PlatformSystemPromptPreviewInvalid.dc.html`, `design/prototype/project/PlatformSystemPromptLoading.dc.html`, `design/prototype/project/PlatformSystemPromptError.dc.html`, `design/prototype/project/PlatformSystemPromptForbidden.dc.html`, `design/prototype/project/PlatformSystemPromptRestoreConfirm.dc.html`, `design/prototype/project/PlatformSystemPromptRestoreRestoring.dc.html`, `design/prototype/project/PlatformSystemPromptRestoreError.dc.html`, `design/prototype/project/PlatformSystemPromptRestored.dc.html`.

Prototype detail (what the approved boards show; the build matches them):

- Screen frame: Platform shell with breadcrumb "Platform / System prompt"; menu Organizations, Capacity, Platform admins, System prompt, Audit log. Title "System prompt"; one "Ticket-execution prompt" section with a tag, "Default" (no custom template saved) or "Customized", and the description copy above.
- Editor: labelled "System prompt template", with a footer line "<n> of 8000 characters. Do not put secrets in the template: it is stored in the database."; buttons "Preview", "Restore default", "Save". The Dirty board (tag "Customized", edited text) is the unsaved-edit state.
- Placeholders section: each row shows the placeholder, a text status "present" or "missing", its meaning, "Sample: <value>" (`https://github.com/acme/app/issues/42`, `acme/app`, `fix the flaky login test`) and an "Insert" button.
- Preview area below: before a preview it reads "Click Preview to see the prompt with sample values. Nothing is saved."; the Preview board shows the rendered text with sample values `https://github.com/acme/widgets/issues/7`, `acme/widgets` and `fix the flaky login test`; while rendering the button reads "Previewing…"; on failure the area reads "Could not render the preview. Your text is untouched."; on invalid text (PreviewInvalid, Invalid) the editor error "Missing required placeholders: {{ticket_url}}, {{user_args}}" shows, the placeholders are marked "missing", and no preview appears.
- Save: the button reads "Saving…" while in flight; success shows the toast "System prompt saved" (tag "Customized"); failure shows the Banner "Could not save. Nothing was applied." with "Your entries are kept. Try again." above the section.
- Restore: the dialog "Restore the default prompt?" with "Your custom prompt is replaced by the built-in one. This applies to new runs.", buttons "Cancel" and "Restore default"; while pending the button reads "Restoring…"; on failure the dialog shows "Could not restore. Nothing was applied." with "Try again."; on success the toast "Default prompt restored" shows and the tag returns to "Default" with the default text (RestoreConfirm, RestoreRestoring, RestoreError, Restored).
- Load states: Loading shows the page title with a busy skeleton body; Error shows "Internal server error", "Request ID: <id>" and a "Retry" button; Forbidden shows, in the tenant shell, "You don't have access", "This area is for platform admins." and a "Go to projects" button.
- Default text on the boards: "Ticket: {{ticket_url}} in {{repository}}. Read it and all its comments with the code host's command-line client (for example gh) before you start. Arguments from the user: {{user_args}} When done, report back on the ticket." followed by the memory/cleanup RULE line and the two `agentdesk-status` instructions.

The approved prototype boards do not change with the API redesign.

**Blocker: Storybook first.** Before any task that implements this UI in `apps/web/src/{app,features}` or wires it to data starts, the related Storybook stories are added or updated and reviewed: every changed or new `ds/`, `components/` and `screens/` piece has a story for each state above (default, loading, empty, error, and the others the spec names), fed from `@/mocks` fixtures, matching the approved prototype boards, with each new board registered in `canvas.json`, `screens/storyIds.ts` and `scripts/parity.mjs` together. The stories are `components/PlaceholderList.stories.tsx`, `components/RestoreDefaultDialog.stories.tsx` and `screens/platformSystemPrompt.stories.tsx` (Default, Customized, Dirty, Invalid, Saving, SaveFailed, Preview, PreviewError, Loading, Error, Forbidden, RestoreConfirm), and the story set covers every board above (Saved, Previewing, PreviewInvalid, RestoreRestoring, RestoreError and Restored included). No UI implementation work begins until that is done.

## Testing

Confirmed by the human at planning time.

| Rule | Behaviour | Layer | Where the test lives | E2E env |
| ---- | --------- | ----- | -------------------- | ------- |
| BR-1 | 403 for tenant roles on all five routes and 401 signed out, before any id lookup (a random id on PUT or DELETE is 403, not 404); real guard; forbidden page; a lower-role e2e | integration; e2e | `apps/api/test/platform-prompt-templates.int.test.ts`; `apps/web/e2e/local/rbac-platform.spec.ts` style | local |
| BR-2 | Platform menu entry opens the page (between Capacity and Audit log) | unit; e2e | route/chrome test; mock Playwright spec | mock |
| BR-3 | Editor shows the contracts default, tagged "Default", when the list is empty | integration; component/story | api int test (empty list); screen story | mock |
| BR-4 | Save persists (POST when the list is empty, PUT when it has one); reload shows the saved text, not default; success toast | integration; component/story; e2e | api int test (201, 200); screen test; mock spec `platform-prompt-templates.spec.ts`; local e2e | local |
| BR-5 | Missing placeholder: Save disabled, 400 with `/template` pointer naming each missing one, nothing saved | unit; integration; component/story | contracts `validateTemplate` test; api int test with `expectContract`; PlaceholderList test | mock |
| BR-6 | Blank or over 8000 chars: 400 with `/template` pointer, saved template unchanged | unit; integration; component/story | `validateTemplate` unit; api int test; screen story | mock |
| BR-7 | Save fails (server error): Banner and editor text kept | component/story; e2e | screen story; mock spec with `serverError` | mock |
| BR-8 | Loading state; load error with Retry | component/story; e2e | screen stories; mock spec | mock |
| BR-9 | Placeholders listed with meaning; Insert adds at the cursor | component/story | PlaceholderList test and story; screen test | mock |
| BR-10 | Preview renders with sample values; saves nothing, starts no run | integration; e2e | api int test (no row written, no run); mock spec | mock |
| BR-11 | Invalid text on Preview: 400 and the UI shows the same error, no preview | integration; component/story; e2e | api int test; screen story; mock spec | mock |
| BR-12 | Restore default behind a confirmation; DELETE 204 and the editor returns to the default; cancel changes nothing; Restore is enabled in the default state and confirming there changes nothing, with no error and no success message; a restore whose DELETE returns 404 refreshes the list silently, with no error and the editor showing the default | integration; component/story; e2e | api int test (404 on a second DELETE); RestoreDefaultDialog test; mock spec with a "restore in default state" case and a case where MSW DELETE returns 404 | mock |
| BR-13 | Default holds the five instruction groups in full; no `{{cli}}`; generic CLI wording | unit | one golden test of the default (the contracts constant) in `packages/contracts/src` | — |
| BR-14 | New run uses the saved template (snapshot at intake) with real values; issue and PR; no row gives the default (null snapshot) | unit; integration; e2e | core render unit test; `packages/core/test/intake.int.test.ts`; worker `run.activities.int.test.ts`; local e2e | local |
| BR-15 | Run created earlier unchanged by later save or restore, including retry and resume | integration; e2e | intake int test (first snapshot unchanged); worker int test (setting changed after seeding: PROMPT unchanged; retry keeps first `final_prompt`; null snapshot renders the default); local e2e | local |
| BR-16 | Args with braces or newlines shown literally on one line, never re-expanded (`$&`, `$1`, backticks too) | unit; integration; e2e | packages/core router tests; worker int test; local e2e with braces and newlines in args | local |
| BR-17 | Missing ticket URL or repository fails non-retryable before any Job exists | integration | worker `run.activities.int.test.ts` | — |
| — | Skill run keeps its first line then the template; custom-prompt rule keeps its text first then the template; unknown `{{x}}` left literal | unit | packages/core router tests | — |
| — | Create and duplicate: POST 201; second POST for the purpose 409; two concurrent POSTs give one 201 and one 409; 404 on PUT or DELETE of an unknown id; the web refetches after a 409 and the next Save is a PUT | integration; component/story; e2e | api int test; screen test; mock and local spec | local |
| — | Audit row on save and restore: action and length, no body; last write wins with two saves both audited | integration | api int test | — |
| — | Org `GET rules prompt-preview` renders the active template; a member still sees it | integration | `apps/api/test/rules.int.test.ts` | — |
| — | Migration 0058: `platform_prompt_templates` has no org_id/RLS, the app role has SELECT/INSERT/UPDATE/DELETE, a second insert of the same purpose fails on the unique constraint, a bad purpose fails the check; `runs.prompt_template` is nullable and existing rows read null | integration | `packages/db/test/migrate.int.test.ts` on existing data; grant test in `packages/db/test` (rls.int.test.ts style) | — |

### Not provable by e2e

- BR-17 (missing URL or repository fails before the agent starts), BR-13 and the render internals (null snapshot, retry behaviour, unknown tokens): the worker and core integration/unit layers prove them; e2e only shows the final prompt. No workflow or signal change, so no replay test (Agent call: testing; revisit if rendering moves into the workflow).
- Migration grants: the migrate and grant integration tests.

### Fakes and fixtures

- New DTO fixture in `apps/web/src/mocks/dto` parsed with the contracts schema; MSW handlers and a scenario in `apps/web/src/mocks/msw` (list, POST 201, PUT 200, DELETE 204, previews 200, with `problem()` 400 with the `/template` pointer for a missing placeholder, a 409 on create, a 404 on delete, and `serverError`), checked by `mocks/msw/contract.test.ts`.
- The built-in default is a constant exported once from `packages/contracts` and reused by core, api, worker and web tests (no copy of the default text except the one golden test). No new fake: `FakeKubeGateway` reads PROMPT via `kube.podEnv`; no GitHub call (ticket URL and repo come from the run row and the fake provider).

### Security tests

Real guard and real `withOrg`/RLS; the access check is never mocked. Cases: allowed (platform admin), denied 403 (tenant roles, all five routes), 401 signed out, preview needs `read` only and writes nothing, a second DELETE is 404, cross-tenant (an org member cannot read or write the setting; a tenant org context cannot reach the table through the app role beyond the intended server paths), at least one role-based e2e (a lower role cannot see or change it). Redaction: `final_prompt` still redacted; the audit payload holds no template body. Templates and values never reach shell, k8s specs or SQL.

### Coverage risks

- Run-sandbox group (`run.activities.impl.ts`) and tenancy/auth groups for the new routes: covered by the worker and api integration tests above.
- Intake (`process-ticket-event.ts`) gains the snapshot read: covered by `intake.int.test.ts`.
- No threshold or baseline change. Determinism: no `Date.now` (audit timestamps via Clock); mock e2e uses the fixed mock clock (SESSION_MOCK_NOW) and unique `e2e-<rand>` tags. The local spec restores the default in `finally` and runs serially because the setting is global (the main flake risk).
- Local e2e: one local spec for the cross-component rules (API, worker, fake pod) and one mock spec for the screen.

## Agent calls

- Agent call: new table `platform_prompt_templates(id uuid, purpose unique with check, template, updated_at, updated_by)` with no org_id/RLS; `runs.prompt_template` snapshot at intake, null means default (architecture: platform data, real item id, one global template enforced by the table).
- Agent call: permissions stay `platform-setting:read|update` (business and architecture: kept per the human).
- Agent call: REST route design, plural `prompt-templates` collection with ids and `prompt-previews`, DELETE 204 then 404 on repeat, built-in default and placeholder list as contracts constants (architecture: REST convention; human change "API does not match with REST API convention").
- Agent call: the template is the fixed system part; the rule's own first part stays first (business: placeholders carry no rule text).
- Agent call: skill rules also get the template after their first line (business).
- Agent call: generic CLI wording in the default, no `{{cli}}` (business: rule 3).
- Agent call: maximum template length 8000 characters (business and architecture).
- Agent call: no fallback to `#ref` when the ticket URL or repository is missing; the run fails before the agent starts (business).
- Agent call: no failure code added; non-retryable ApplicationFailure (architecture).
- Agent call: unknown `{{x}}` tokens stay literal, no extra rule (architecture).
- Agent call: last write wins, no version column, both saves audited; 409 only for a duplicate create (business and architecture).
- Agent call: validation errors are 400 problem+json with a `/template` pointer (architecture: backend.md §4).
- Agent call: audit payload is action and length, not the body (business: keep the log small).
- Agent call: the org rules form preview renders the active template (business: otherwise it lies).
- Agent call: ds `TextArea` instead of `CodeEditor` (ui-ux: caret access for Insert).
- Agent call: Save is POST when the list is empty and PUT when it has one; the first item is used if several come back; the list is refetched after a 409 (ui-ux).
- Agent call: Restore default persists immediately (ui-ux: confirmation fits a destructive action).
- Agent call: no unsaved-changes guard (ui-ux: not requested).
- Agent call: menu icon is an existing `Icon` name chosen at build time (ui-ux).
- Agent call: copy follows existing Platform page style (ui-ux).
- Agent call: no replay test since no workflow change (testing).

## Open questions

None.

## E2E requirements

These rules are requirements. Each is what a user can see at the UI (Platform Admin > System Prompt; runs only show its effect through the run's final prompt); the feature is done when every case below passes as an e2e spec. Derived from this spec's business rules and its prototype boards, not from the code.

### Rules

| Id | Category | Rule | Source |
| -- | -------- | ---- | ------ |
| BR-1 | permission | When a non-platform-admin opens the System Prompt page or calls its routes (read, preview, save, restore), they get a forbidden page or 403 and see no template text. | spec ## Business rules > Rules |
| BR-2 | conditional-display | When a platform admin opens Platform Admin, they see a "System Prompt" entry → it opens a page with a multiline editor. | spec ## Business rules > Rules |
| BR-3 | persistence | When no custom template was ever saved, the platform admin sees the built-in default text in the editor and the page marks it as the default. | spec ## Business rules > Rules |
| BR-4 | persistence | When a platform admin saves a valid template, they see a success message → after a reload the editor shows the saved text, no longer marked as the default. | spec ## Business rules > Rules |
| BR-5 | validation | When the editor text lacks `{{ticket_url}}`, `{{repository}}` or `{{user_args}}`, the platform admin cannot save it → an error names each missing placeholder and nothing is saved. | spec ## Business rules > Rules |
| BR-6 | validation | When the text is blank or over 8000 characters, the platform admin cannot save it → an error is shown and the saved template stays unchanged. | spec ## Business rules > Rules |
| BR-7 | feedback-state | When a save fails (server error), the platform admin sees an error message and their editor text is kept. | spec ## Business rules > Rules |
| BR-8 | conditional-display | While the template loads, the page shows a loading state. If loading fails, it shows an error state with a retry control. | spec ## Business rules > Rules |
| BR-9 | conditional-display | The page lists the three placeholders with their meaning (ticket_url: URL of the issue or pull request; repository: full repository name; user_args: text after the slash command) → an "insert" control on each adds it at the cursor in the editor. | spec ## Business rules > Rules |
| BR-10 | calculation | When a platform admin clicks Preview, they see the current editor text rendered with fixed sample values for the three placeholders → the template is not saved (a reload shows the old text) and no run is created. | spec ## Business rules > Rules |
| BR-11 | validation | When the editor text is invalid and the admin clicks Preview, they see the same validation error and no preview. | spec ## Business rules > Rules |
| BR-12 | state-transition | When a platform admin clicks Restore default, they see a confirmation → on confirm the editor shows the built-in default and it is marked as default, after a reload too. On cancel nothing changes. When the default is already in force, Restore default is enabled and confirming changes nothing and shows no error. | spec ## Business rules > Rules |
| BR-13 | state-transition | When the built-in default text is restored, it contains the ticket-reading, report-back, memory-limit, cleanup and `agentdesk-status done` / `needs_input` instructions in full. | spec ## Business rules > Rules |
| BR-14 | persistence | When a run is created after a save, its shown final prompt uses the saved template with that run's real ticket URL, repository and user args (issue and pull request alike). With no saved template it uses the default. | spec ## Business rules > Rules |
| BR-15 | persistence | When a template is saved or restored while a run is in progress or queued, that run's prompt (including after a retry or resume) is unchanged. Only later runs use the new text. | spec ## Business rules > Rules |
| BR-16 | calculation | When the user args contain `{{ticket_url}}` or other braces, or span several lines, the run prompt shows them literally on one line and they are not expanded again. | spec ## Business rules > Rules |
| BR-17 | feedback-state | When a run is created without a ticket URL or repository, the run fails with a visible error before the agent starts, and no partial prompt is sent. | spec ## Business rules > Rules |

### Test cases

#### BR-1: Tenant roles are refused

| Case | Type | Env | Given | Steps | Expected |
| ---- | ---- | --- | ----- | ----- | -------- |
| TC-1.1 | permission | local | A platform admin has saved a custom template; signed in as an org admin (not a platform admin) | 1. Open `/platform/system-prompt` | The forbidden page shows "You don't have access" and "This area is for platform admins."; no template text is visible. |
| TC-1.2 | permission | local | Signed in as an org member | 1. Open `/platform/system-prompt` | The forbidden page shows; no template text is visible. |
| TC-1.3 | permission | local | Signed in as an org viewer | 1. Open `/platform/system-prompt` | The forbidden page shows; no template text is visible. |
| TC-1.4 | permission | local | Signed in as a project-role user with no platform permission | 1. Open `/platform/system-prompt` | The forbidden page shows; no template text is visible. |
| TC-1.5 | permission | local | Signed in as an org admin; a custom template exists | 1. `GET /api/platform/prompt-templates?purpose=ticket-execution` 2. `POST /api/platform/prompt-templates` with `{purpose, template}` 3. `PUT /api/platform/prompt-templates/<random uuid>` with `{template}` 4. `DELETE /api/platform/prompt-templates/<random uuid>` 5. `POST /api/platform/prompt-previews` with `{purpose, template}` | Every response is 403 (the random id gives 403, not 404); no response body contains template text. |
| TC-1.6 | permission | local | Signed out | 1. `GET /api/platform/prompt-templates?purpose=ticket-execution` | The response is 401. |
| TC-1.7 | permission | local | Signed in as a platform admin | 1. Open `/platform/system-prompt` | The page opens with the editor (allowed role works, so the refusal is role-based). |

#### BR-2: Menu entry opens the page

| Case | Type | Env | Given | Steps | Expected |
| ---- | ---- | --- | ----- | ----- | -------- |
| TC-2.1 | positive | mock | Signed in as a platform admin | 1. Open Platform Admin 2. Read the menu 3. Select "System prompt" | The menu lists Organizations, Capacity, Platform admins, System prompt, Audit log in that order; the page opens at `/platform/system-prompt` with the breadcrumb "Platform / System prompt", the title "System prompt" and a multiline editor labelled "System prompt template". |
| TC-2.2 | navigation | mock | Signed in as a platform admin | 1. Open `/platform/system-prompt` directly | The same page opens with the multiline editor. |

#### BR-3: Default shown when nothing is saved

| Case | Type | Env | Given | Steps | Expected |
| ---- | ---- | --- | ----- | ----- | -------- |
| TC-3.1 | positive | mock | Platform admin; the list has no template | 1. Open the System prompt page | The editor holds the built-in default text, starting "Ticket: {{ticket_url}} in {{repository}}."; the section tag reads "Default". |
| TC-3.2 | negative | mock | Platform admin; the list has one customized template | 1. Open the System prompt page | The editor holds the saved text; the tag reads "Customized", not "Default". |

#### BR-4: Save persists

| Case | Type | Env | Given | Steps | Expected |
| ---- | ---- | --- | ----- | ----- | -------- |
| TC-4.1 | positive | local | Platform admin; no custom template saved | 1. Open the System prompt page 2. Append the line "Always answer in French." to the editor text (all three placeholders still present) 3. Press **Save** | The toast "System prompt saved" shows; the tag reads "Customized". |
| TC-4.2 | persistence | local | TC-4.1 done | 1. Reload the page | The editor shows the saved text including "Always answer in French."; the tag reads "Customized". |
| TC-4.3 | state | local | A custom template is already saved | 1. Open the page 2. Change the text, keeping all placeholders 3. Press **Save** 4. Reload | The toast "System prompt saved" shows; after the reload the editor shows the newer text; no error appears (a second save is an update). |
| TC-4.4 | boundary | local | Platform admin | 1. Enter a valid text of exactly 8000 characters containing the three placeholders 2. Press **Save** 3. Reload | The toast "System prompt saved" shows; after the reload the editor shows the 8000-character text. |
| TC-4.5 | state | local | Two admin sessions open on the page, no template saved | 1. In session A press **Save** with a valid text 2. In session B (still showing the default) press **Save** with a different valid text | Session B shows the Banner "Could not save. Nothing was applied." and keeps its text; pressing **Save** again in session B shows the toast "System prompt saved"; after a reload the editor shows B's text. |

#### BR-5: Missing placeholders block Save

| Case | Type | Env | Given | Steps | Expected |
| ---- | ---- | --- | ----- | ----- | -------- |
| TC-5.1 | negative | mock | Platform admin on the page | 1. Delete `{{ticket_url}}` and `{{user_args}}` from the editor | **Save** is disabled; the editor error reads "Missing required placeholders: {{ticket_url}}, {{user_args}}"; the placeholder list marks those two "missing" and `{{repository}}` "present". |
| TC-5.2 | negative | mock | Platform admin on the page | 1. Delete only `{{repository}}` | **Save** is disabled; the error names `{{repository}}` only. |
| TC-5.3 | negative | mock | Platform admin; as TC-5.1 | 1. Reload the page | The editor shows the previously saved text or the default; nothing was saved. |
| TC-5.4 | negative | mock | Platform admin; the server answers a save with 400 and a `/template` pointer naming a missing placeholder | 1. Press **Save** | The same field error shows on the editor; the saved template is unchanged. |
| TC-5.5 | boundary | mock | Platform admin | 1. Replace the text with "{{ticket_url}} {{repository}} {{user_args}}" (each exactly once) | No error; **Save** is enabled; all three placeholders show "present". |
| TC-5.6 | negative | mock | Platform admin | 1. Type `{{ticketurl}}` in place of `{{ticket_url}}` (other two present) | **Save** is disabled; the error names `{{ticket_url}}` (wrong spelling does not count). |

#### BR-6: Blank or too long text

| Case | Type | Env | Given | Steps | Expected |
| ---- | ---- | --- | ----- | ----- | -------- |
| TC-6.1 | negative | mock | Platform admin on the page | 1. Clear the editor completely | **Save** is disabled; an error is shown; the footer reads "0 of 8000 characters". |
| TC-6.2 | negative | mock | Platform admin | 1. Replace the text with spaces and a newline only | **Save** is disabled; an error is shown. |
| TC-6.3 | boundary | mock | Platform admin | 1. Enter a text of 8001 characters containing the three placeholders | **Save** is disabled; an error is shown; the footer reads "8001 of 8000 characters". |
| TC-6.4 | boundary | mock | Platform admin | 1. Enter a text of exactly 8000 characters containing the three placeholders | No error; **Save** is enabled; the footer reads "8000 of 8000 characters". |
| TC-6.5 | negative | mock | Platform admin; a custom template is saved | 1. Enter the 8001-character text 2. Reload the page | The editor shows the earlier saved text. |

#### BR-7: Save failure keeps the text

| Case | Type | Env | Given | Steps | Expected |
| ---- | ---- | --- | ----- | ----- | -------- |
| TC-7.1 | negative | mock | Platform admin; the mocked save answers with a server error (`serverError`) | 1. Edit the text, keeping the placeholders 2. Press **Save** | The Banner "Could not save. Nothing was applied." with "Your entries are kept. Try again." shows; the editor still holds the edited text; no toast "System prompt saved". |
| TC-7.2 | state | mock | As TC-7.1 | 1. Press **Save** again after the mock recovers | The toast "System prompt saved" shows. |

#### BR-8: Loading and load error

| Case | Type | Env | Given | Steps | Expected |
| ---- | ---- | --- | ----- | ----- | -------- |
| TC-8.1 | state | mock | Platform admin; the list call is delayed | 1. Open the page | The title "System prompt" shows with a busy skeleton body, no editor text yet. |
| TC-8.2 | negative | mock | The list call fails with a server error | 1. Open the page | The error state shows "Internal server error", "Request ID: <id>" and a "Retry" button. |
| TC-8.3 | state | mock | As TC-8.2, then the mock recovers | 1. Press **Retry** | The editor loads with the default text and the tag "Default". |

#### BR-9: Placeholder list and Insert

| Case | Type | Env | Given | Steps | Expected |
| ---- | ---- | --- | ----- | ----- | -------- |
| TC-9.1 | positive | mock | Platform admin on the page | 1. Read the Placeholders section | It reads "Agent Desk fills these in for each run. All three are required."; each row shows its placeholder, status "present", the meaning ("URL of the issue or pull request", "Repository full name", "Text after the slash command"), a "Sample: <value>" and an "Insert" button. |
| TC-9.2 | positive | mock | Editor text is "AB" with the caret between A and B | 1. Press **Insert {{repository}}** | The editor holds "A{{repository}}B"; focus is in the editor. |
| TC-9.3 | state | mock | The text lacks `{{user_args}}` | 1. Press **Insert {{user_args}}** | The placeholder is added at the caret; its status changes from "missing" to "present"; the missing-placeholder error clears if it was the only one. |

#### BR-10: Preview

| Case | Type | Env | Given | Steps | Expected |
| ---- | ---- | --- | ----- | ----- | -------- |
| TC-10.1 | positive | mock | Platform admin with the default text | 1. Read the preview area 2. Press **Preview** | Before: "Click Preview to see the prompt with sample values. Nothing is saved." After: the text shows with `https://github.com/acme/widgets/issues/7`, `acme/widgets` and "fix the flaky login test" in place of the placeholders. |
| TC-10.2 | state | mock | Preview in flight | 1. Press **Preview** | The button reads "Previewing…" while rendering. |
| TC-10.3 | negative | mock | An edited, unsaved text containing "Always answer in French." | 1. Press **Preview** 2. Reload the page | The preview contains the edit; after the reload the editor shows the old text. |
| TC-10.4 | negative | local | Platform admin; note the run list before | 1. Press **Preview** 2. Open the runs list | The run list is unchanged; no run was created. |
| TC-10.5 | negative | mock | The preview call fails | 1. Press **Preview** | The area reads "Could not render the preview. Your text is untouched."; the editor text is unchanged. |

#### BR-11: Preview of invalid text

| Case | Type | Env | Given | Steps | Expected |
| ---- | ---- | --- | ----- | ----- | -------- |
| TC-11.1 | negative | mock | Editor text lacks `{{ticket_url}}` and `{{user_args}}` | 1. Press **Preview** | The editor error "Missing required placeholders: {{ticket_url}}, {{user_args}}" shows; the placeholders are marked "missing"; no rendered preview appears. |
| TC-11.2 | negative | mock | The editor is blank | 1. Press **Preview** | A validation error shows; no preview appears. |

#### BR-12: Restore default

| Case | Type | Env | Given | Steps | Expected |
| ---- | ---- | --- | ----- | ----- | -------- |
| TC-12.1 | state | mock | A customized template is saved | 1. Press **Restore default** | A dialog "Restore the default prompt?" shows with "Your custom prompt is replaced by the built-in one. This applies to new runs." and the buttons "Restore default" and "Cancel". |
| TC-12.2 | positive | mock | As TC-12.1 | 1. Press **Restore default** in the dialog 2. Reload | The toast "Default prompt restored" shows; the editor holds the built-in default; the tag reads "Default"; after the reload the same. |
| TC-12.3 | negative | mock | As TC-12.1 | 1. Press **Cancel** | The dialog closes; the editor text and the tag "Customized" are unchanged; focus returns to the Restore default button. |
| TC-12.4 | state | mock | No custom template (default in force) | 1. Check **Restore default** 2. Press it 3. Confirm | The button is enabled; the dialog closes; the editor and the tag "Default" are unchanged; no error and no toast. |
| TC-12.5 | state | mock | A customized template shown, but the mocked DELETE returns 404 | 1. Press **Restore default** 2. Confirm | No error shows; the page refreshes silently and the editor shows the default with the tag "Default". |
| TC-12.6 | negative | mock | The mocked DELETE fails with a server error | 1. Press **Restore default** 2. Confirm | The dialog shows "Could not restore. Nothing was applied." with "Try again."; the editor is unchanged. |
| TC-12.7 | state | mock | Restore in flight | 1. Confirm in the dialog | The dialog button reads "Restoring…". |

#### BR-13: Default content

BR-13: Not e2e: the default is a contracts constant covered by one golden test; the e2e only shows part of it; proved by unit (spec ## Testing).

#### BR-14: Run uses the saved template

| Case | Type | Env | Given | Steps | Expected |
| ---- | ---- | --- | ----- | ----- | -------- |
| TC-14.1 | positive | local | A platform admin saved a template that contains the three placeholders and the line "CUSTOM-MARK" | 1. Trigger a run from an issue comment with args "fix login" 2. Open the run and read its final prompt | The final prompt contains "CUSTOM-MARK" and the issue's real URL, the repository's full name and "fix login" in place of the placeholders; no `{{` placeholder remains. |
| TC-14.2 | positive | local | As TC-14.1 | 1. Trigger a run from a pull-request comment 2. Read the final prompt | It contains "CUSTOM-MARK" and the pull request URL. |
| TC-14.3 | positive | local | No custom template (default restored) | 1. Trigger a run from an issue comment 2. Read the final prompt | It shows the default text with the real URL, repository and args; no "CUSTOM-MARK". |

#### BR-15: Earlier runs keep their prompt

| Case | Type | Env | Given | Steps | Expected |
| ---- | ---- | --- | ----- | ----- | -------- |
| TC-15.1 | state | local | A run exists (in progress) created with the default | 1. Save a template containing "LATER-MARK" 2. Reopen that run and read its final prompt | The prompt has no "LATER-MARK". |
| TC-15.2 | state | local | A run created with a saved template "EARLY-MARK" | 1. Restore the default 2. Reopen the run | The prompt still contains "EARLY-MARK". |
| TC-15.3 | state | local | A run created before a save, then retried or resumed after it | 1. Save a different template 2. Retry or resume the run 3. Read its final prompt | The prompt is the one from creation. |
| TC-15.4 | positive | local | As TC-15.1 | 1. Create a new run 2. Read its final prompt | The new run contains "LATER-MARK". |

#### BR-16: User args shown literally

| Case | Type | Env | Given | Steps | Expected |
| ---- | ---- | --- | ----- | ----- | -------- |
| TC-16.1 | positive | local | Any template in force | 1. Trigger a run with args `see {{ticket_url}} and {{x}}` 2. Read the final prompt | The args show literally as `see {{ticket_url}} and {{x}}`; the ticket URL does not appear in their place. |
| TC-16.2 | boundary | local | Any template in force | 1. Trigger a run with args on three lines (line1, line2, line3) 2. Read the final prompt | The args show on one line ("line1 line2 line3"). |
| TC-16.3 | boundary | local | Any template in force | 1. Trigger a run with args `cost $& $1 ` + a backtick-quoted word | `$&`, `$1` and the backticks show as typed. |
| TC-16.4 | boundary | local | Any template in force | 1. Trigger a run with empty args | The run is created; the prompt shows an empty value after "Arguments from the user:" with no error. |

#### BR-17: Missing URL or repository

BR-17: Not e2e: e2e can only show a run's final prompt, and a run without URL or repository cannot be made from the surface; proved by integration, worker `run.activities.int.test.ts` (spec ## Testing).

### Open questions

- Q1 (BR-14, BR-15, BR-16; TC-14.1 to TC-16.4): No source names where in the UI a run's final prompt is read (screen, tab or label). Until answered, the cases assert the content of the run's shown final prompt.
- Q2 (BR-6; TC-6.1, TC-6.2, TC-6.3): No source gives the error wording for a blank or over-8000-character text. Until answered, the cases assert that an error is shown on the editor and Save is disabled.
- Q3 (BR-1; TC-1.2 to TC-1.4): The spec names the roles only as "org admin, member, viewer, project roles". Until answered, the cases use one user per named role without specifying the project role.
- Q4 (BR-15; TC-15.3): No source says how a tester triggers a retry or resume at the surface. Until answered, the case asserts only that the prompt after a retry or resume equals the one at creation.
