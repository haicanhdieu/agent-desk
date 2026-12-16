<!-- dev-plan: kind=spec id=merge-agents-into-connectors rev=3 hash=274e88e0cc1a source=issue#521 -->
# Merge agents into connectors design

Status: draft. Sensitive paths: none (web only; the route guard and what each role sees are touched, so access tests are required, but no listed sensitive path changes).
Source: issue #521

## Summary

Under project admin, agent configuration lives on the Agents page and connector configuration on the Connections page, although an agent is also a plugin. The Connections page becomes the one place where a project admin sees and adds connected plugins of every type (agent, repo, board), in one list with a type filter and one "Add connector" button. The Agents destination is retired and every link to it points to Connections. The page and menu item keep the name "Connections". Plugins are enabled by platform and org admins (ADR-0114); a project admin connects an enabled plugin with real credentials, and the result is a row on this page.

## Business rules

Confirmed by the human at planning time.

### Goal

One project-admin page, Connections, to manage every connected plugin of the project: agent, repo and board. Retire the separate Agents page and repoint every reference to it. A connector is an agent, repo (code) or board plugin connected with real credentials; a plugin may offer several. Login plugins are never listed or selectable here.

### Actors

| Actor | May do |
| ----- | ------ |
| Project admin or owner (holds `agent:read`, `agent:update`, `connection:read`, `connection:create`) | See agent, repo and board rows; add any enabled plugin; use every row action |
| Reader (holds `connection:read`, with or without `agent:read`, no add permission) | Sees the rows it may read; no Add connector; no row actions |
| Member or viewer (holds neither `agent:read` nor `connection:read`) | Gets the no-access page on Connections; sees no rows, no filter and no Add connector; adds nothing |
| Platform or org admin | Enable or disable plugins (ADR-0114); not changed here |

### Rules

Surface: UI (the Connections page and the old Agents address in the web app; no API change).

| Id    | Category            | Trigger                                                                                                                                                                       | Expected result                                                                                                                                                                                                  |
| ----- | ------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| BR-1  | conditional-display | A user opens Connections                                                                                                                                                      | One list of the project's connectors; each row shows plugin logo and name, account or model, what it is (Agent, Repo, Board or several) and status; no sections                                                  |
| BR-2  | conditional-display | A member or viewer (no `connection:read`) opens Connections                                                                                                                     | They get the no-access page: no list, no agent rows, no filter; the page guard stays `connection:read`                                                                                               |
| BR-3  | filter              | The page opens with no filter in the address                                                                                                                                  | Filter bar shows every kind the user may read as on; list shows all rows                                                                                                                                         |
| BR-4  | filter              | The user turns a kind off, or back on                                                                                                                                         | Rows only of that kind hide or return; a multi-kind row stays while any of its kinds is on                                                                                                                       |
| BR-5  | filter              | The user tries to turn off the last kind that is on                                                                                                                           | It stays on; the list is never blank because of the filter                                                                                                                                                       |
| BR-6  | navigation          | The user reloads, shares the address or presses Back after changing the filter                                                                                                | The same filter shows again (filter is in the address)                                                                                                                                                           |
| BR-7  | order               | The list shows several kinds                                                                                                                                                  | Sorted by kind: agent, repo, board rows; a multi-kind row by its first kind; within a kind, today's order                                                                                                        |
| BR-8  | conditional-display | A user who may add at least one kind opens Connections with the list ready                                                                                                    | One "Add connector" button in the page title row, no second add button; member or viewer sees none                                                                                                               |
| BR-9  | navigation          | An admin selects Add connector                                                                                                                                                | A pane beside the list lists every plugin enabled for the org that they may add, with logo, name and what it is; agent plugins only with `agent:update`, repo and board plugins only with `connection:create`    |
| BR-10 | conditional-display | The admin opens the Add connector choices                                                                                                                                     | No login plugin appears in the choices or in the list; login methods stay with the platform admin                                                                                                                |
| BR-11 | navigation          | The admin picks a plugin                                                                                                                                                      | The pane shows that plugin's own credential form under its logo and name, with Back to the choices; agent plugin opens the agent form, repo or board plugin opens the connect form; fields, validation and messages as today |
| BR-12 | state               | The admin saves valid credentials                                                                                                                                             | Pane closes, success message shows, new connector appears in the list under its kind; a refused field saves nothing and the pane stays open with its errors                                                      |
| BR-13 | permission          | An admin opens a row or selects its action (Reconnect, Edit, Test, Delete, Disconnect)                                                                                        | The pane or dialog that kind has today; one pane at a time (opening one closes the other); only actions the user may do show                                                                                    |
| BR-14 | permission          | A member or viewer opens an address that opens an agent form (`?agent=`)                                                                                                      | They get the no-access page, no pane and no agent data; the API still answers 403 for agent calls                                                                                                                          |
| BR-15 | feedback-state      | One source of rows fails to load, or rows are loading                                                                                                                         | Error with Retry in the list while the rows that loaded still show; loading rows while loading                                                                                                                   |
| BR-16 | conditional-display | The project has no connectors of the shown kinds                                                                                                                              | One empty state; a user who may add also sees the Add connector button                                                                                                                                           |
| BR-17 | state               | A plugin is disabled by platform or org, or removed                                                                                                                           | Its connector rows show Unavailable and cannot be edited or reconnected; Add connector choices leave it out; if no plugin is enabled the pane says none is available                                              |
| BR-18 | navigation          | A user opens the old Agents address (`/desk/agent` with no tab, or with `?agent=` or paging)                                                                                  | They land on Connections; an old `?agent=<uuid>` link opens that agent's edit form, an old `?agent=new` link opens the Add connector picker; no 404; menu has no Agents entry                                                                                                                         |
| BR-19 | navigation          | A user follows an in-app link that pointed to the Agents destination (project list, switcher, project creation finish, onboarding checklist, run-detail "Replace credential", connection health actions) | They land on Connections, on that row's form where the link named an agent                                                                                                                                       |
| BR-20 | navigation          | A user opens Repository and board, Limits or Delete project at `/desk/agent?tab=github`, `?tab=limits`, `?tab=danger`                                                         | They see them as today; unchanged by this run                                                                                                                                                                    |

### Not observable

- The list is built from two existing data sources and the filter runs in the web page; the effect is covered by BR-3 to BR-7 and BR-15.
- API, permission and data are unchanged; no rule.

### States

Connector states (Unavailable, health) are unchanged. Added moves are pane open and close (one at a time) and filter changes. Forbidden: the agent form without `agent:read` (BR-14), turning off the last kind (BR-5), a login plugin in the list or choices (BR-10).

### Limits and validation

Three kinds (agent, repo, board), at least one on; no new input fields. The filter lives in `?kind=` with values `agent`, `repo`, `board`; a missing, empty or invalid value means every readable kind on. Forms are unchanged.

### Edge cases

- One kind enabled only: the list and the choices hold that kind.
- A plugin offering repo and board is one row, shown under either filter.
- A bad `?agent=` shows no pane.
- A plugin disabled while a pane is open shows Unavailable after the next load.
- A user who may add one kind sees the choices of that kind only.

### Tenancy and permission

Org from the session, project from the path. Agent calls need `agent:*`, connection calls `connection:*`. Page guard stays `connection:read` at project level. Another org or project returns 404. A member or viewer holds no `connection:read`, gets the no-access page and sees no agent data. No role gains access, and no permission or role changes (ADR-0104); the API stays the authority.

### Lifecycle, compatibility and side effects

No lifecycle change. The old Agents destination redirects, and the menu loses its Agents entry. Side effects: only the existing toasts and dialogs. The connector-page-redesign BR-1..22 and plugin-management BR-18..20 rules still hold.

### Out of scope

The other three tabs of the Agent route (Repository and board, Limits, Delete project).

## Architecture

Confirmed by the human at planning time.

### Overview

```mermaid
flowchart LR
    Agents["agents.list all (packages/contracts)"] --> Rows["pluginRows mapper (apps/web)"]
    Conns["projectConnections.list (packages/contracts)"] --> Rows
    Rows --> List["ProjectPluginList (apps/web)"]
    Plugins["projectPlugins.list (packages/contracts)"] --> Picker["ProjectPluginPicker (apps/web)"]
    Route["Connections route (apps/web)"] --> List
    Route --> Picker
    Picker --> Pane["AgentPane / ConnectPane (apps/web)"]
    Old["desk/agent route (apps/web)"] -->|"redirect"| Route
    classDef new fill:#dfd
    classDef changed fill:#ffd
    class Rows,List,Picker new
    class Route,Old,Pane changed
```

Web only (`apps/web`; `web -> contracts` only). No core, db, api, worker, runner or Kubernetes change; no provider adapter, secret or event change. Credentials stay in the SecretStore through the existing agent and connection save paths. Query keys are unchanged, so invalidations still work. One list is built from two reads (agents, connections). Agents and connections stay separate tables.

Model: admins enable plugins (platform, org). A project admin connects an enabled plugin with a real credential, and it then shows as a connector on the Connections page. One list, one filter bar, one Add button, one pane, sorted by type by default. Login plugins are never listed (ADR-0114). Agents are connected plugins like connectors (ADR-0105, ADR-0111).

Row model (web mapper `features/connections/pluginRows.ts`): one row per connected plugin. Type is `agent` (agent configuration), `repo` (connection with `capabilities.code`) or `board` (connection with `capabilities.board`). A connection with both appears under both filters; its sort key is its first type. Default order: agent, repo, board. No user sort control. The filter values `agent|repo|board` are a web-local const in `pluginRows.ts`; `PluginKind` (`agent|connector`) is not used for the filter and stays for the admin Plugins pages. The bar offers only types the viewer may read.

Add: one button opens a picker of enabled plugins from `useProjectPlugins` (`agents` plus `connectors`; never login). An agent plugin opens the agent credential form (AgentPane, provider preselected from `add=<pluginId>`, with Back to the choices and no second provider picker; decided by the human at story review); a connector plugin opens ConnectPane. One pane at a time, last opened wins. Row actions stay per source inside one row shell. Unavailable plugins read "Unavailable" (ADR-0114).

`/desk/agent`: the Agents destination is removed; the bare address (no `tab`) redirects to Connections; `?agent=new` becomes `?add=new`, `?agent=<uuid>` becomes `?edit=<uuid>`. The github, limits and danger destinations stay.

Failure: one read failing keeps the other source's rows and shows an inline error with Retry; both failing shows the page error. A hidden kind's query is disabled. Agents are read whole (`deskQueries.allAgents`), connections whole.

### Data model

Migration: No schema change.

No schema change, no migration, no backfill.

### API

No new or changed endpoint. Reused: `agents.list` (`agent:read`), `projectConnections.list` (`connection:read`), `projectPlugins.list` (`project:read`, returns `{ connectors, agents }`, no login plugins). The API is the authority (rule 7).

Web address (not API): `/o/$org/p/$project/desk/connections` keeps its path. Search params: `kind` (list of `agent|repo|board`, default all), `add` (`new` or a plugin id), `edit` (an agent row uuid), `reconnect` (a connection uuid), and the existing `connected`, `connectError`, `requestId`. No `agent`, `page` or `pageSize`.

Access: route guard stays `connection:read` (project). Agent rows, the agent filter chip, agent plugins in the picker and `?edit=` need `agent:read` / `agent:update`; connector plugins in the picker need `connection:create`. A member or viewer holds no `connection:read` and gets the no-access page. No role is widened.

Naming: no new API path; the web address above keeps its existing path, checked against `docs/conventions/backend.md` §12.

### Folder structure

All paths are under `apps/web/`.

```text
apps/web/
├── src/
│   ├── app/
│   │   ├── routeTree.gen.ts                              # M  generated
│   │   ├── routes/
│   │   │   ├── o.$org.p.$project.desk.connections.tsx    # M  search params, one list, one Add, one pane
│   │   │   ├── o.$org.p.$project.desk.agent.tsx          # M  Agents destination, agent/page search removed; redirect rules
│   │   │   ├── o.$org.projects.index.tsx                 # M  link repointed
│   │   │   ├── o.$org.projects.new.$step.tsx             # M  link repointed
│   │   │   ├── o.$org.p.$project.desk.rules.tsx          # M  link repointed
│   │   │   ├── o.$org.p.$project.runs.$run.tsx           # M  link repointed
│   │   │   └── o.$org.p.$project.runs.index.tsx          # M  link repointed
│   │   └── shell/
│   │       └── ShellHost.test.tsx                        # M  names the old address
│   ├── components/
│   │   ├── ProjectPluginList.tsx                         # A  unified list and row shell (folds in AgentList and ConnectionList)
│   │   ├── ProjectPluginList.module.css                  # A
│   │   ├── ProjectPluginList.stories.tsx                 # A
│   │   ├── ProjectPluginList.test.tsx                    # A
│   │   ├── ProjectPluginPicker.tsx                       # A  Add picker of enabled plugins of every type
│   │   ├── ProjectPluginPicker.module.css                # A
│   │   ├── ProjectPluginPicker.stories.tsx               # A
│   │   ├── ProjectPluginPicker.test.tsx                  # A
│   │   ├── index.ts                                      # M  exports (if it exports AgentList, ConnectionList, ConnectorPicker; check at plan time)
│   │   ├── AgentList.tsx                                 # M  reduced or removed (D if nothing else uses it)
│   │   ├── AgentList.stories.tsx                         # M  reduced or removed
│   │   ├── AgentList.test.tsx                            # M  reduced or removed
│   │   ├── ConnectionList.tsx                            # M  reduced or removed (D if nothing else uses it)
│   │   ├── ConnectionList.stories.tsx                    # M  reduced or removed
│   │   ├── ConnectionList.test.tsx                       # M  reduced or removed
│   │   ├── OnboardingChecklist.test.tsx                  # M  names the old address
│   │   └── WebhookConfigDialog.test.tsx                  # M  names the old address
│   ├── features/
│   │   ├── connections/
│   │   │   ├── pluginRows.ts                             # A  row model, type, sort, filter, per-source rights
│   │   │   ├── pluginRows.test.ts                        # A
│   │   │   └── connections.route.test.tsx                # M  names the old address
│   │   ├── desk/
│   │   │   ├── agent.pane.ts                             # M  useAgentPane takes add/edit and a preselected provider, not ?agent=
│   │   │   ├── frame.ts                                  # M  projectPaths.agent and repositoryAndBoard callers; Agents link repointed
│   │   │   ├── frame.test.ts                             # M  projectPaths for the repointed links
│   │   │   ├── agent.route.test.tsx                      # M
│   │   │   ├── agent.tabs.route.test.tsx                 # M
│   │   │   ├── bareRedirect.route.test.tsx               # M
│   │   │   └── rules.route.test.tsx                      # M
│   │   ├── chrome/
│   │   │   ├── nav.ts                                    # M  Agents menu item removed
│   │   │   ├── routeChrome.ts                            # M  Agents menu item removed
│   │   │   ├── useShellData.ts                           # M  AGENT_ITEM_DESTINATIONS
│   │   │   ├── nav.test.ts                               # M
│   │   │   ├── routeChrome.test.ts                       # M
│   │   │   └── useShellData.test.tsx                     # M
│   │   ├── access/
│   │   │   └── deskAccess.route.test.tsx                 # M
│   │   ├── onboarding/
│   │   │   ├── checklist.ts                              # M  link repointed
│   │   │   └── checklist.test.ts                         # M
│   │   ├── projects/
│   │   │   ├── switchTarget.ts                           # M  link repointed
│   │   │   ├── switchTarget.test.ts                      # M
│   │   │   └── projects.route.test.tsx                   # M
│   │   ├── runs/
│   │   │   ├── detail.map.test.ts                        # M
│   │   │   ├── detail.route.test.tsx                     # M
│   │   │   ├── map.test.ts                               # M
│   │   │   └── runs.route.test.tsx                       # M
│   │   └── setup/
│   │       └── setup.route.test.tsx                      # M
│   ├── screens/
│   │   ├── ProjectConnections.tsx                        # M  one Add button, filter bar, one list
│   │   ├── DeskAgent.tsx                                 # M  Agents destination parts removed or moved
│   │   ├── DeskAgentPanels.tsx                           # M  Agents destination parts removed or moved
│   │   ├── DeskRules.tsx                                 # M  link repointed
│   │   ├── connections.stories.tsx                       # M  states of the merged page
│   │   ├── desk.test.tsx                                 # M
│   │   ├── runDetail.test.tsx                            # M
│   │   ├── runs.stories.tsx                              # M
│   │   └── runs.test.tsx                                 # M
│   └── mocks/
│       ├── connection.ts                                 # M  links repointed
│       ├── onboarding.ts                                 # M  links repointed
│       ├── runDetail.tsx                                 # M  links repointed
│       └── dto/
│           ├── audit.ts                                  # M  links repointed
│           ├── autoResumeRuns.test.ts                    # M
│           └── lifecycleRuns.test.ts                     # M
└── e2e/
    ├── mock/
    │   ├── connectors-list.spec.ts                       # A  filter bar, one Add picker, redirect of the old address
    │   ├── agent-layout.spec.ts                          # M  only the lines that open the Agents destination
    │   ├── agent-limits.spec.ts                          # M
    │   ├── agent-model.spec.ts                           # M
    │   ├── agent-tabs.spec.ts                            # M
    │   ├── agents-delete.spec.ts                         # M
    │   ├── agents-editor-edit.spec.ts                    # M
    │   ├── agents-editor.spec.ts                         # M
    │   ├── agents-list.spec.ts                           # M
    │   ├── auto-resume.spec.ts                           # M
    │   ├── checklist.spec.ts                             # M
    │   ├── connect-methods.spec.ts                       # M
    │   ├── desk-access.spec.ts                           # M
    │   ├── drawer.spec.ts                                # M
    │   ├── jira-connect.spec.ts                          # M
    │   ├── phone-pages.spec.ts                           # M
    │   ├── project-audit.spec.ts                         # M
    │   ├── project-members.spec.ts                       # M
    │   ├── project-menu.spec.ts                          # M
    │   ├── project-pickers.spec.ts                       # M
    │   ├── repo-board-sections.spec.ts                   # M
    │   ├── resources-limits.spec.ts                      # M
    │   ├── resources-run-reasons.spec.ts                 # M
    │   ├── resume-and-links.spec.ts                      # M
    │   ├── rule-agent.spec.ts                            # M
    │   ├── setup-repo-board.spec.ts                      # M
    │   ├── side-nav.spec.ts                              # M
    │   ├── smaller-items.spec.ts                         # M
    │   ├── top-bar-sticky.spec.ts                        # M
    │   ├── top-bar.spec.ts                               # M
    │   └── trigger.spec.ts                               # M  (the github, limits, danger lines stay)
    └── local/
        ├── helpers.ts                                    # M
        ├── org-plugins.spec.ts                           # M
        ├── plugins.spec.ts                               # M
        ├── rbac-project-admin-desk.spec.ts               # M
        ├── resources-platform-unset.spec.ts              # M
        ├── rule-model.spec.ts                            # M
        ├── side-nav-project-access.spec.ts               # M
        └── rbac-agents.spec.ts                           # M  role cases on the merged page (path confirmed at plan time)
```

Docs: none (ADR-0101, `docs/conventions/frontend.md` and `docs/runbooks/connect-gitlab.md` were checked and need no change).

### Third-party libraries

None new. Existing: TanStack Router search params, `FilterChip`.

### Services and integrations

None new or changed.

### Configuration

No config change.

### Other decisions

- Contracts: none. Reuses `AgentPluginDto`, `AvailablePluginsDto`, the agent list DTO and `ProjectConnectionItemDto` (`capabilities.code|board`). The filter values are a web-local const, not an API value.
- No event, worker or workflow change.
- Sensitive paths: none. Access tests are re-run against the merged route with the real guard (member or viewer gets the no-access page, other project 404, other org, admin on P1 gets nothing in P2).
- ADR: no change (see Docs above).

## UI and Storybook

Screens and components this changes:
- Connections screen (`ProjectConnections`): page header "Connections" with one "Add connector" button in the title row, then the filter bar, then one list, and one pane beside the list. States drawn: default (mixed), each kind filtered (agent, repo, board), agent and board together, repo and board together, loading (skeleton rows), empty (empty state with "Add connector"), empty read-only (a member: no button), empty after filter, agents failed, connections failed, both failed (route error), agent unavailable, a member without `agent:read` (connections only, no Agent chip, no Add connector, no row actions), narrow phone list and phone pane (the pane replaces the list), plus the existing connect, reconnect, disconnect, webhook and per-provider states of the page.
- `ProjectPluginList` (new): the filter bar and the list with its row shell. Stories: Mixed, Interactive, AgentOnly, RepositoryOnly, BoardOnly, AgentAndBoard, RepositoryAndBoard, Loading, Empty, EmptyReadOnly, EmptyAfterFilter, AgentsFailed, ConnectionsFailed, BothFailed, NoAgentAccess, AgentUnavailable.
- `ProjectPluginPicker` (new; `ConnectorPicker` stays as it is): one radio card per enabled plugin the viewer may add, each with logo, name and type chip(s). Stories: AllTypes, AgentSelected, Loading, Failed, NoneEnabled, ConnectorsOnly, AgentsOnly, OneTypeEnabled.
- `AgentRow` gains an optional type chip (story WithTypeChip); `ConnectionRow` gains an optional `typeLabels` prop with chips beside the name (story WithTypeChips, changed).
- `FilterChip` is the type filter: toggle chips in a labelled group, a check on each chip that is on, several can be on together.
- `AgentPane` (new clone, changed): takes `preselectedProvider` and `onBack`. In Add mode the provider is the one picked in the Add connector picker, shown with "Back to the choices", and there is no second provider picker. The Add stories (AddClaudeCode, AddCodex, AddOpenCodeNothingPicked, AddOpenCodeCredentialsFile, AddOpenCodeEndpointAndKey, AddOpenCodeEndpointNoKey, AddOpenCodeEmptyCredentialSaving, AddSaving, AddTesting, AddFieldErrors, AddEndpointFieldError, PhoneAdd) preselect their provider; AddWithoutProvider is removed; Edit and View stories are unchanged.
- Pane shell: the picker pane titled "Add connector"; the agent form (add and edit) and the connect form in the same pane position, one at a time; Back to the choices.
- `DeskAgent` loses the Agents destination; the shell menu loses the Agents item.

User flows:
1. Open Connections: see one list of connectors in kind order (agent, repo, board), every row with a type chip (the agent row shows "Agent", a repo or board row shows "Repository" and/or "Board"); filter bar above it.
2. Toggle chips: any combination can be on together (for example Agent and Board); rows narrow to rows with any selected kind; the last chip on stays on; the address keeps `?kind=`. A viewer without `agent:read` has no Agent chip.
3. Click "Add connector": the pane lists the enabled plugins the user may connect; pick one; its form opens with that plugin already chosen and a Back to the choices (agent: credential and model, no second provider picker; repo or board: connect methods and setup fields); save; the pane closes and the row appears.
4. Row menu: edit, reconnect, test, set default, delete or disconnect, by row type.
5. Open an old Agents address: land on Connections; `?agent=<uuid>` opens that agent's edit form, `?agent=new` opens the Add connector picker.

Copy: page title and menu item "Connections"; filter hint "Show: select one or more kinds"; chips "Agent", "Repository", "Board"; the same labels as row type chips; button and pane title "Add connector"; picker legend "Connector" with help "Pick what to connect to this project."; picker empty "No plugins are available to connect."; picker error "The plugins could not be loaded."; list intro "Agents, repositories and boards this project is connected to."; empty "No connectors yet" with body "Add a connector. Then pick this project's repository and board."; empty after filter "No <kind> connectors yet" for one kind, "No connectors of these kinds yet" for several; failures "Agents could not be loaded." and "Repositories and boards could not be loaded." with Retry; loading label "Loading connectors". Other copy existing.

Visual: design tokens only; layout as `ProjectConnections` today (shellSplitMain, PageHeader); one scrolling list under the fixed header and filter bar; pane beside the list. Focus returns to the opener of the pane; the list region is keyboard reachable (labelled "Connectors list").

Next stories: `apps/web/design/next-stories/merge-agents-into-connectors/`: Components/ProjectPluginList#Mixed, #Interactive, #AgentOnly, #RepositoryOnly, #BoardOnly, #AgentAndBoard, #RepositoryAndBoard, #Loading, #Empty, #EmptyReadOnly, #EmptyAfterFilter, #AgentsFailed, #ConnectionsFailed, #BothFailed, #NoAgentAccess, #AgentUnavailable (new); Components/ProjectPluginPicker#AllTypes, #AgentSelected, #Loading, #Failed, #NoneEnabled, #ConnectorsOnly, #AgentsOnly, #OneTypeEnabled (new); Components/AgentRow#WithTypeChip (new); Components/ConnectionRow#WithTypeChips (new) and Components/ConnectionRow (changed: optional `typeLabels` prop, chips beside the name); Components/AgentPane (new clone, changed: `preselectedProvider` and `onBack`; the Add stories listed above preselect their provider, AddWithoutProvider removed, Edit and View unchanged); Screens/Connections (changed: all `ProjectConnections*` stories, including `ProjectConnectionsFilterAgentAndBoard` and `ProjectConnectionsAddAgentForm`, whose add form preselects the provider chosen in the picker, with no second provider picker). Every other story in the folder is an unchanged baseline copy. Changes the human asked for while reviewing them: (1) several kinds can be selected together, such as agent and board; (2) every row has a type chip, not only the agent row. Decided by the human, not an agent call: (3) the agent add form preselects the provider picked in the Add connector picker, as the Architecture section says.

**Blocker: stories first.** The plan's first task promotes the next stories into `apps/web/src`; before it is done, no task that implements this UI in `apps/web/src/{app,features}` or wires it to data starts. No UI implementation work begins until that is done.

## Testing

Confirmed by the human at planning time.

Test files: mapper and matcher in `apps/web/src/features/connections/pluginRows.test.ts`; list in `apps/web/src/components/ProjectPluginList.test.tsx`; picker in `apps/web/src/components/ProjectPluginPicker.test.tsx`; page in `apps/web/src/features/connections/connections.route.test.tsx`; mock e2e in `apps/web/e2e/mock/connectors-list.spec.ts`.

| Rule  | Behaviour                                                                                                                             | Layer                                         | Where the test lives                                                                                                              | E2E env |
| ----- | ------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------- | ------- |
| BR-1  | One list, no sections; row shows logo, name, account or model, type label, status                                                     | unit (mapper), route, component/story         | `pluginRows.test.ts`, `connections.route.test.tsx`, `ProjectPluginList` stories                                                   | mock    |
| BR-2  | Member or viewer: no-access page, no rows, no chips                                                                                  | route                                         | `connections.route.test.tsx`; `e2e/local/rbac-agents.spec.ts`, `side-nav-project-access.spec.ts`                                  | local   |
| BR-3  | No `?kind=`: every readable type on, all rows                                                                                         | route                                         | `connections.route.test.tsx`; `connectors-list.spec.ts`                                                                           | mock    |
| BR-4  | Turning a kind off or on hides or returns its rows; multi-kind row stays while any kind is on; request count (agents read stops only when agent is off, connections read only when repo and board are both off) | unit (matcher), route (MSW request count) | `pluginRows.test.ts`, `connections.route.test.tsx`; `connectors-list.spec.ts` | mock    |
| BR-5  | Last kind on cannot be turned off (`aria-pressed` stays on)                                                                           | unit (matcher), route                         | `pluginRows.test.ts`, `connections.route.test.tsx`; `connectors-list.spec.ts`                                                     | mock    |
| BR-6  | Invalid or empty `?kind=` means all on; reload, Back and a shared address keep the filter                                             | unit (Zod), route, e2e                        | `pluginRows.test.ts`, `connections.route.test.tsx`; `connectors-list.spec.ts`                                                     | mock    |
| BR-7  | Order agent, repo, board; multi-kind row by its first kind                                                                            | unit (sort), route                            | `pluginRows.test.ts`, `connections.route.test.tsx`; `connectors-list.spec.ts`                                                     | mock    |
| BR-8  | One "Add connector" in the title row; none for member or viewer                                                                       | route                                         | `connections.route.test.tsx`; `connectors-list.spec.ts`; `rbac-agents.spec.ts`                                                    | mock    |
| BR-9  | Choices list enabled plugins the user may add (permissions by enabled plugins)                                                        | unit (picker builder), route                  | `ProjectPluginPicker.test.tsx`, `connections.route.test.tsx`; `connectors-list.spec.ts`; `rbac-agents.spec.ts` (member denied)    | mock    |
| BR-10 | No login plugin in choices or list, also with a platform login method configured                                                      | unit (login plugin in input), route           | `ProjectPluginPicker.test.tsx`, `connections.route.test.tsx`; `connectors-list.spec.ts`                                           | mock    |
| BR-11 | Picking opens that plugin's form: agent plugin the agent form, repo or board plugin the connect form; Back to the choices             | route                                         | `connections.route.test.tsx`; `connectors-list.spec.ts`                                                                           | mock    |
| BR-12 | Valid save closes the pane, toast, row appears under its kind; refused field keeps the pane and errors                                | route                                         | `connections.route.test.tsx`; `connectors-list.spec.ts` (agent and connector via the fake provider)                               | mock    |
| BR-13 | Each row action opens its existing pane or dialog; one pane at a time; only permitted actions                                         | route                                         | `connections.route.test.tsx`; re-pointed `agents-*` and `connections` mock specs                                                  | mock    |
| BR-14 | Member or viewer with `?agent=`: no-access page, no pane, no agent data; API 403 on forged agent calls                                           | route (real guard), e2e                       | `connections.route.test.tsx`, `deskAccess.route.test.tsx`; `e2e/local/rbac-agents.spec.ts`                                        | local   |
| BR-15 | Loading rows; one source failed shows other rows plus Retry                                                                           | route, component/story                        | `connections.route.test.tsx`, `connections.stories.tsx`; `connectors-list.spec.ts`                                                | mock    |
| BR-16 | One empty state; Add connector shown only if the user may add                                                                         | route, component/story                        | `connections.route.test.tsx`, `connections.stories.tsx`; `connectors-list.spec.ts`                                                | mock    |
| BR-17 | Unavailable row, no edit or reconnect, plugin left out of the choices, "none available" message                                       | route                                         | `connections.route.test.tsx`; `e2e/local/org-plugins.spec.ts`, `plugins.spec.ts` (org-disabled plugin)                            | local   |
| BR-18 | Old Agents address redirects; `?agent=<uuid>` opens that agent's edit form, `?agent=new` opens the Add connector picker; no Agents menu entry | route (bareRedirect pattern), unit (nav) | `bareRedirect.route.test.tsx`, `nav.test.ts`, `routeChrome.test.ts`, `ShellHost.test.tsx`; mock `side-nav.spec.ts`, `agent-tabs.spec.ts` | mock    |
| BR-19 | Every Agents-destination link lands on Connections (run-detail "Replace credential" lands on that row's form)                          | unit, route                                   | `frame.test.ts`, `switchTarget.test.ts`, projects, setup and run-detail route tests; mock link-origin cases in `connectors-list.spec.ts` | mock    |
| BR-20 | The three kept tabs unchanged (`?tab=github`, `?tab=limits`, `?tab=danger`)                                                           | route, e2e                                    | `bareRedirect.route.test.tsx` (TC-82.6) and `agent.tabs.route.test.tsx` kept; `side-nav.spec.ts` TC-82.6, `agent-tabs.spec.ts` TC-55.1, 55.2, 56.1 to 56.4 kept; sidebar shows three destinations | mock    |

### Not provable by e2e

None. Provider-agnostic names for the new code are checked by `src/provider-agnostic.test.ts` (unit); routes and the route tree are generated.

### Fakes and fixtures

None new. Reuse `@/mocks` (agents, connections, plugins DTOs), MSW (`mocks/msw/agentsApi.ts`, `connections.ts`, `plugins.ts`), the fake provider and the fake-board plugin. Possibly new project fixtures built from existing ones (both types on, agents only, connectors only). Local seed uses existing `project-admin.ts` and `rbac-cast.ts`.

### Security tests

Access tests of `desk/agent` move to the Connections route at the same strength, through the real guard (no mocked access check): 403 for a lacking role, 404 other project, cross-org, project scope (admin on P1 gets nothing in P2). A member or viewer gets the no-access page: no rows, no chips and no picker. At least one role-based e2e: a lower role cannot add or see agents (`rbac-agents.spec.ts`). Names and labels render as text only (existing row tests).

### Coverage risks

Removing agent-list code from `DeskAgent` can lower the apps/web baseline if tests are deleted but code stays; the code moves with its tests, and the mapper unit tests and route tests cover the changed lines (80% on changed lines). The kept tab code keeps its tests. No threshold or baseline change.

## Agent calls

- Agent call: the page guard stays `connection:read`; agent rows, form and add need `agent:read` / `agent:update`, repo and board need `connection:create` (business: no permission change, ADR-0104).
- Agent call: filter kinds are Agent, Repo, Board (business: the human named agent, board, repo; `PluginKind` agent|connector is too coarse).
- Agent call: the filter lives in the address `?kind=`; at least one kind stays on; a multi-kind row shows while any of its kinds is on (business).
- Agent call: sort is agent, then repo, then board, a multi-kind row by its first kind, no sort control, today's order within a kind (business).
- Agent call: Add choices list only plugins the user may add (business: ADR-0104).
- Agent call: old Agents addresses redirect, not 404 (business).
- Agent call: the Add picker is a new `ProjectPluginPicker`; `ConnectorPicker` is left as is (architecture: it is typed to `ProviderDto` and connector copy, and agents carry `AgentPluginDto`, so one component for both would need a union prop and rewritten stories and tests).
- Agent call: old `?agent=new` goes to `?add=new`, the picker step, not the agent form (architecture: the agent form needs a plugin, and the picker is where one is chosen).
- Agent call: old `?agent=<uuid>` goes to `?edit=<uuid>` (architecture: the same row opens in the pane).
- Agent call: filter, add step and open row live in the URL (architecture: reload and links keep them, as `add` and `reconnect` already do).
- Agent call: agents are read whole with `deskQueries.allAgents`, no paging (architecture: one list cannot page two sources).
- Agent call: a partial read failure keeps the other source's rows (architecture: one failing read never blanks the page, as the Agents tab does today).
- Agent call: the list component is named `ProjectPluginList` (architecture: `components/PluginList.tsx` is the admin list).
- Agent call: the `/desk/agent` route keeps serving the other three `?tab=` destinations unchanged, with the Agents destination gone (architecture: the human put the other tabs out of scope).
- Agent call: the button label is "Add connector" and the page and menu keep "Connections" (architecture: the human wrote "Add connector"; T2 kept the name Connections).
- Agent call: a row's types come from its plugin's capabilities (agent; code is Repo; board is Board), so a repo-and-board connector shows under both chips (ui-ux: matches when any selected type applies).
- Agent call: no new fake (testing: existing MSW mocks, fake provider and fake-board plugin suffice).

## Open questions

- None.

## E2E requirements

These rules are requirements. Each is what a user can see at the UI (the Connections page and the old Agents address in the web app; no API change); the feature is done when every case below passes as an e2e spec. Derived from this spec's business rules and ADR-0104, ADR-0114, not from the code.

### Rules

| Id    | Category            | Trigger                                                                                                                                                                       | Expected result                                                                                                                                                                                                  | Source                                                   |
| ----- | ------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------- |
| BR-1  | conditional-display | A user opens Connections                                                                                                                                                      | One list of the project's connectors; each row shows plugin logo and name, account or model, what it is (Agent, Repo, Board or several) and status; no sections                                                  | merge-agents-into-connectors spec, Business rules > Rules |
| BR-2  | conditional-display | A member or viewer (no `connection:read`) opens Connections                                                                                                                     | They get the no-access page: no list, no agent rows, no filter; the page guard stays `connection:read`                                                                                               | same, Rules; Tenancy and permission                      |
| BR-3  | filter              | The page opens with no filter in the address                                                                                                                                  | Filter bar shows every kind the user may read as on; list shows all rows                                                                                                                                         | same, Rules; Limits and validation                       |
| BR-4  | filter              | The user turns a kind off, or back on                                                                                                                                         | Rows only of that kind hide or return; a multi-kind row stays while any of its kinds is on                                                                                                                       | same, Rules; Edge cases                                  |
| BR-5  | filter              | The user tries to turn off the last kind that is on                                                                                                                           | It stays on; the list is never blank because of the filter                                                                                                                                                       | same, Rules; States                                      |
| BR-6  | navigation          | The user reloads, shares the address or presses Back after changing the filter                                                                                                | The same filter shows again (filter is in the address)                                                                                                                                                           | same, Rules; Limits and validation                       |
| BR-7  | order               | The list shows several kinds                                                                                                                                                  | Sorted by kind: agent, repo, board rows; a multi-kind row by its first kind; within a kind, today's order                                                                                                        | same, Rules; Architecture > Overview (row model)         |
| BR-8  | conditional-display | A user who may add at least one kind opens Connections with the list ready                                                                                                    | One "Add connector" button in the page title row, no second add button; member or viewer sees none                                                                                                               | same, Rules; UI and Storybook                            |
| BR-9  | navigation          | An admin selects Add connector                                                                                                                                                | A pane beside the list lists every plugin enabled for the org that they may add, with logo, name and what it is; agent plugins only with `agent:update`, repo and board plugins only with `connection:create`    | same, Rules; Architecture > API (Access)                 |
| BR-10 | conditional-display | The admin opens the Add connector choices                                                                                                                                     | No login plugin appears in the choices or in the list; login methods stay with the platform admin                                                                                                                | same, Rules; ADR-0114                                    |
| BR-11 | navigation          | The admin picks a plugin                                                                                                                                                      | The pane shows that plugin's own credential form under its logo and name, with Back to the choices; agent plugin opens the agent form, repo or board plugin opens the connect form; fields, validation and messages as today | same, Rules; UI and Storybook (user flows)              |
| BR-12 | state               | The admin saves valid credentials                                                                                                                                             | Pane closes, success message shows, new connector appears in the list under its kind; a refused field saves nothing and the pane stays open with its errors                                                      | same, Rules                                              |
| BR-13 | permission          | An admin opens a row or selects its action (Reconnect, Edit, Test, Delete, Disconnect)                                                                                        | The pane or dialog that kind has today; one pane at a time (opening one closes the other); only actions the user may do show                                                                                    | same, Rules                                              |
| BR-14 | permission          | A member or viewer opens an address that opens an agent form (`?agent=`)                                                                                                      | They get the no-access page, no pane and no agent data; the API still answers 403 for agent calls                                                                                                                          | same, Rules; Tenancy and permission                      |
| BR-15 | feedback-state      | One source of rows fails to load, or rows are loading                                                                                                                         | Error with Retry in the list while the rows that loaded still show; loading rows while loading                                                                                                                   | same, Rules; UI and Storybook (Copy)                     |
| BR-16 | conditional-display | The project has no connectors of the shown kinds                                                                                                                              | One empty state; a user who may add also sees the Add connector button                                                                                                                                           | same, Rules; UI and Storybook (Copy)                     |
| BR-17 | state               | A plugin is disabled by platform or org, or removed                                                                                                                           | Its connector rows show Unavailable and cannot be edited or reconnected; Add connector choices leave it out; if no plugin is enabled the pane says none is available                                              | same, Rules; ADR-0114                                    |
| BR-18 | navigation          | A user opens the old Agents address (`/desk/agent` with no tab, or with `?agent=` or paging)                                                                                  | They land on Connections; an old `?agent=<uuid>` link opens that agent's edit form, an old `?agent=new` link opens the Add connector picker; no 404; menu has no Agents entry                                   | same, Rules; Architecture > Overview                     |
| BR-19 | navigation          | A user follows an in-app link that pointed to the Agents destination (project list, switcher, project creation finish, onboarding checklist, run-detail "Replace credential", connection health actions) | They land on Connections, on that row's form where the link named an agent                                                                                                                                       | same, Rules                                              |
| BR-20 | navigation          | A user opens Repository and board, Limits or Delete project at `/desk/agent?tab=github`, `?tab=limits`, `?tab=danger`                                                         | They see them as today; unchanged by this run                                                                                                                                                                    | same, Rules; Out of scope                                |

### Test cases

Common data: a project with an agent row (Agent), a repo row (Repository), a board row (Board) and a repo-and-board row (Repository and Board). "Admin" holds `agent:read`, `agent:update`, `connection:read`, `connection:create`. "Member" holds neither `connection:read` nor `agent:read`. "Reader" holds `connection:read` and not `agent:read`; "Reader with agents" holds `connection:read` and `agent:read` and no add permission.

#### BR-1: One list with typed rows

| Case   | Type     | Env  | Given                                                   | Steps                                | Expected                                                                                                                                                                                  |
| ------ | -------- | ---- | ------------------------------------------------------- | ------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| TC-1.1 | positive | mock | Admin; project has the four common-data rows            | 1. Open Connections                  | One list ("Connectors list") holds all four rows; each shows plugin logo and name, account or model, a type chip ("Agent", "Repository", "Board"; the repo-and-board row shows "Repository" and "Board") and a status; there are no section headings; the page title is "Connections" |
| TC-1.2 | negative | mock | Same                                                    | 1. Open Connections 2. Look at the side menu | The menu has a "Connections" item and no "Agents" item                                                                                                                              |

#### BR-2: Member and viewer get the no-access page

| Case   | Type       | Env   | Given                                                          | Steps                                       | Expected                                                                                                                  |
| ------ | ---------- | ----- | -------------------------------------------------------------- | ------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------- |
| TC-2.1 | permission | local | Signed in as a member; project has agent, repo and board rows  | 1. Open Connections                         | The "You don't have access" page shows; no list, no chips, no agent data |
| TC-2.2 | permission | local | Signed in as a viewer; same project                            | 1. Open Connections                         | Same as TC-2.1                                                                                                           |
| TC-2.3 | permission | local | Signed in as an admin; same project                            | 1. Open Connections                         | The agent row shows and the filter bar has an "Agent" chip (the rule does not apply to an admin)                          |
| TC-2.4 | permission | local | Signed in as an admin of project P1; project P2 has an agent   | 1. Open Connections of P1                   | Only P1's rows show; nothing of P2 shows                                                                                  |
| TC-2.5 | permission | local | Signed in as an admin of org B; org A has connectors           | 1. Open the Connections address of an org A project | The page does not show org A data (not-found result, not a denial that confirms the record exists)                  |

#### BR-3: No filter means every readable kind on

| Case   | Type     | Env  | Given                                       | Steps                                      | Expected                                                                                              |
| ------ | -------- | ---- | ------------------------------------------- | ------------------------------------------ | ----------------------------------------------------------------------------------------------------- |
| TC-3.1 | positive | mock | Admin; four common-data rows                | 1. Open Connections with no `kind` in the address | "Agent", "Repository" and "Board" chips are all on; the list shows all four rows                |
| TC-3.2 | boundary | mock | Reader (holds connection:read, not agent:read); repo and board rows                 | 1. Open Connections with no `kind` in the address | "Repository" and "Board" chips are on; all rows show                                             |

#### BR-4: Turning a kind off or on

| Case   | Type     | Env  | Given                        | Steps                                                                  | Expected                                                                                                                  |
| ------ | -------- | ---- | ---------------------------- | ---------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------- |
| TC-4.1 | positive | mock | Admin; four common-data rows | 1. Open Connections 2. Turn "Agent" off                                | The agent row hides; the repo, board and repo-and-board rows stay                                                         |
| TC-4.2 | positive | mock | Same, "Agent" off            | 1. Turn "Agent" on                                                     | The agent row returns                                                                                                     |
| TC-4.3 | state    | mock | Same                         | 1. Turn "Repository" off                                               | The repo row hides; the repo-and-board row stays because "Board" is still on                                              |
| TC-4.4 | state    | mock | Same                         | 1. Turn "Repository" off 2. Turn "Board" off                           | Only the agent row shows: the repo-and-board row hides because both its kinds are off                                       |
| TC-4.5 | positive | mock | Same                         | 1. Turn "Agent" off, "Repository" off, leaving "Board" on              | Board and repo-and-board rows show; no agent or repo-only row                                                             |

#### BR-5: The last kind stays on

| Case   | Type     | Env  | Given                                          | Steps                                                | Expected                                                                          |
| ------ | -------- | ---- | ---------------------------------------------- | ---------------------------------------------------- | --------------------------------------------------------------------------------- |
| TC-5.1 | boundary | mock | Admin; only "Agent" on (others turned off)     | 1. Press the "Agent" chip                            | "Agent" stays on; the agent row still shows; the list is not blank                |
| TC-5.2 | boundary | mock | Reader (holds connection:read, not agent:read); only "Board" on                        | 1. Press the "Board" chip                            | "Board" stays on; board rows still show                                           |
| TC-5.3 | boundary | mock | Admin; two kinds on                            | 1. Turn one off                                      | It turns off (the rule does not block while another kind is on)                   |

#### BR-6: The filter lives in the address

| Case   | Type       | Env  | Given                                  | Steps                                                                                       | Expected                                                              |
| ------ | ---------- | ---- | -------------------------------------- | ------------------------------------------------------------------------------------------- | --------------------------------------------------------------------- |
| TC-6.1 | positive   | mock | Admin; four common-data rows           | 1. Open Connections 2. Turn "Agent" off 3. Reload the page                                  | The address has `?kind=`; "Agent" is still off after reload; agent row hidden |
| TC-6.2 | positive   | mock | Same                                   | 1. Open the address with `?kind=board` in a new tab                                         | Only "Board" is on; board and repo-and-board rows show                 |
| TC-6.3 | positive   | mock | Same                                   | 1. Open Connections 2. Turn "Agent" off 3. Press the browser Back button                    | "Agent" is on again and the agent row shows                            |
| TC-6.4 | negative   | mock | Same                                   | 1. Open the address with `?kind=` empty 2. Open it again with `?kind=bogus`                 | Each time every kind is on and all rows show; no error                 |
| TC-6.5 | boundary   | mock | Reader (holds connection:read, not agent:read) | 1. Open the address with `?kind=agent`                                                      | No "Agent" chip; the list shows repo and board rows (an unreadable kind leaves every readable kind on) |

#### BR-7: Order agent, repo, board

| Case   | Type     | Env  | Given                                                                        | Steps               | Expected                                                                                          |
| ------ | -------- | ---- | ---------------------------------------------------------------------------- | ------------------- | ------------------------------------------------------------------------------------------------- |
| TC-7.1 | positive | mock | Admin; rows created in the order board, repo, agent                          | 1. Open Connections | Rows read agent, then repo, then board                                                            |
| TC-7.2 | boundary | mock | Admin; a repo-and-board row, a board row and a repo row                      | 1. Open Connections | The repo row and the repo-and-board row come before the board row (a multi-kind row sorts by its first kind) |
| TC-7.3 | positive | mock | Admin; two repo rows                                                         | 1. Open Connections | The two repo rows keep the order they had before this change within the kind                      |

#### BR-8: One Add connector button

| Case   | Type       | Env  | Given                                      | Steps                | Expected                                                                  |
| ------ | ---------- | ---- | ------------------------------------------ | -------------------- | ------------------------------------------------------------------------- |
| TC-8.1 | positive   | mock | Admin; connectors present                  | 1. Open Connections  | Exactly one "Add connector" button, in the page title row; no other add button on the page |
| TC-8.2 | permission | mock | Reader (holds connection:read and agent:read, no add permission) (cannot add any kind) | 1. Open Connections  | No "Add connector" button                                                  |
| TC-8.3 | permission | mock | A user who may add only repo and board (`connection:create`, no `agent:update`) | 1. Open Connections | One "Add connector" button shows                       |
| TC-8.4 | negative   | mock | Admin; list still loading                  | 1. Open Connections while the lists are loading | The button is not shown a second time at any point                |

#### BR-9: Add connector choices

| Case   | Type       | Env  | Given                                                                                          | Steps                                          | Expected                                                                                                             |
| ------ | ---------- | ---- | ---------------------------------------------------------------------------------------------- | ---------------------------------------------- | -------------------------------------------------------------------------------------------------------------------- |
| TC-9.1 | positive   | mock | Admin; the org enabled one agent, one repo and one board plugin                                 | 1. Open Connections 2. Press "Add connector"   | A pane titled "Add connector" opens beside the list with a "Connector" group: one choice per enabled plugin, each with logo, name and type chip(s); legend help "Pick what to connect to this project." |
| TC-9.2 | permission | mock | User with `connection:create` and no `agent:update`; same plugins                              | 1. Press "Add connector"                       | Only the repo and board plugins show; no agent plugin                                                                |
| TC-9.3 | permission | mock | User with `agent:update` and no `connection:create`; same plugins                              | 1. Press "Add connector"                       | Only the agent plugin shows                                                                                          |
| TC-9.4 | boundary   | mock | Org enabled only one kind of plugin                                                            | 1. Press "Add connector"                       | Only that kind's plugins show                                                                                        |
| TC-9.5 | negative   | mock | A plugin not enabled for the org                                                               | 1. Press "Add connector"                       | That plugin is not in the choices                                                                                    |
| TC-9.6 | state      | mock | The plugins could not be loaded                                                                | 1. Press "Add connector"                       | The pane says "The plugins could not be loaded."                                                                     |

#### BR-10: No login plugin

| Case    | Type     | Env  | Given                                                                  | Steps                                                         | Expected                                                              |
| ------- | -------- | ---- | ---------------------------------------------------------------------- | ------------------------------------------------------------- | --------------------------------------------------------------------- |
| TC-10.1 | negative | mock | Admin; a login plugin exists and a platform login method is configured | 1. Open Connections 2. Press "Add connector"                  | The choices hold no login plugin                                      |
| TC-10.2 | negative | mock | Same                                                                   | 1. Open Connections                                           | The list has no row for the login plugin                              |

#### BR-11: Picking a plugin opens its form

| Case    | Type     | Env  | Given                                           | Steps                                                                    | Expected                                                                                                                       |
| ------- | -------- | ---- | ----------------------------------------------- | ------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------ |
| TC-11.1 | positive | mock | Admin; an agent plugin is enabled               | 1. Press "Add connector" 2. Pick the agent plugin                        | The pane shows the agent credential form under that plugin's logo and name, with "Back to the choices"; there is no second provider picker |
| TC-11.2 | positive | mock | Admin; a repo plugin is enabled                 | 1. Press "Add connector" 2. Pick the repo plugin                         | The pane shows the connect form (connect methods and setup fields) under that plugin's logo and name, with "Back to the choices" |
| TC-11.3 | positive | mock | Admin; a board plugin is enabled                | 1. Press "Add connector" 2. Pick the board plugin                        | Same as TC-11.2 for the board plugin                                                                                           |
| TC-11.4 | positive | mock | Admin, on an agent form from the picker         | 1. Press "Back to the choices"                                           | The pane shows the choices again; nothing was saved                                                                            |

#### BR-12: Saving

| Case    | Type     | Env  | Given                                                       | Steps                                                                                           | Expected                                                                                                      |
| ------- | -------- | ---- | ----------------------------------------------------------- | ----------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------- |
| TC-12.1 | positive | mock | Admin; the fake provider (agent) is enabled                 | 1. Press "Add connector" 2. Pick the agent plugin 3. Fill valid credentials 4. Save             | The pane closes; a success message shows; the new agent row appears in the list under the agent rows          |
| TC-12.2 | positive | mock | Admin; the fake-board plugin is enabled                     | 1. Press "Add connector" 2. Pick the board plugin 3. Fill valid values 4. Save                  | The pane closes; a success message shows; the new row appears among the board rows                             |
| TC-12.3 | negative | mock | Admin; the agent form open                                  | 1. Fill a value the field refuses 2. Save                                                       | The pane stays open; an error shows on that field; the list gains no row                                      |
| TC-12.4 | negative | mock | Admin; the connect form open                                | 1. Fill a value the field refuses 2. Save                                                       | Same as TC-12.3 for the connector                                                                             |

#### BR-13: Row actions and panes

| Case    | Type       | Env  | Given                                                       | Steps                                                                       | Expected                                                                                          |
| ------- | ---------- | ---- | ----------------------------------------------------------- | --------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------- |
| TC-13.1 | positive   | mock | Admin; an agent row                                         | 1. Open the agent row's menu 2. Choose Edit                                 | The agent edit form opens in the pane, as the Agents page showed it before                        |
| TC-13.2 | positive   | mock | Admin; a connection row needing reconnect                   | 1. Choose Reconnect on it                                                   | The reconnect pane opens, as before                                                               |
| TC-13.3 | positive   | mock | Admin; rows                                                 | 1. Use Test on an agent row 2. Use Delete on an agent row 3. Use Disconnect on a connection row | Each opens or runs the dialog or action it had before on its own page                             |
| TC-13.4 | state      | mock | Admin; the agent edit pane open                             | 1. Open a connection row's action that opens a pane                         | The agent pane closes; only the connection pane shows                                             |
| TC-13.5 | state      | mock | Admin; a connection pane open                               | 1. Press Edit on an agent row                                               | The connection pane closes; only the agent form shows                                             |
| TC-13.6 | permission | mock | Reader (holds connection:read and agent:read, no add permission); can read agents but not update them | 1. Open an agent row's menu                                                 | Edit, Delete and other write actions do not show                                                  |
| TC-13.7 | permission | mock | A user without `connection:create` and with `connection:read` | 1. Open a connection row's menu                                          | Only the actions the user may do show                                                             |

#### BR-14: Member or viewer with an agent address

| Case    | Type       | Env   | Given                                                            | Steps                                                                    | Expected                                                                                                      |
| ------- | ---------- | ----- | ---------------------------------------------------------------- | ------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------- |
| TC-14.1 | permission | local | Member; an agent exists with id A1                               | 1. Open `/desk/agent?agent=A1`                                           | The old address is refused by its own guard: the "You don't have access" page shows; no pane; no agent name or data anywhere on the page |
| TC-14.2 | permission | local | Member                                                           | 1. Open the Connections address with `?edit=A1`                          | The "You don't have access" page shows; no pane; no agent data                                                                        |
| TC-14.3 | permission | local | Viewer                                                           | 1. Open `/desk/agent?agent=new`                                          | The old address is refused by its own guard: the "You don't have access" page shows; no pane                                                                                 |
| TC-14.4 | permission | local | Member                                                           | 1. Send an agent read request (`GET` of the project's agents)            | The response is 403                                                                                           |
| TC-14.5 | permission | local | Member                                                           | 1. Send an agent create request (`POST` to the project's agents)         | The response is 403                                                                                           |
| TC-14.6 | negative   | local | Admin                                                            | 1. Open the Connections address with `?edit=` of an agent id that does not exist | The list shows; no pane (a bad id shows no pane)                                                      |

#### BR-15: Loading and partial failure

| Case    | Type     | Env  | Given                                              | Steps                                              | Expected                                                                                                                 |
| ------- | -------- | ---- | -------------------------------------------------- | -------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------ |
| TC-15.1 | state    | mock | Admin; the rows are slow to load                   | 1. Open Connections                                | Loading rows show with the label "Loading connectors" until the rows arrive                                              |
| TC-15.2 | negative | mock | Admin; the agents read fails, connections load     | 1. Open Connections                                | The repo and board rows show; an error "Agents could not be loaded." with "Retry" shows in the list                      |
| TC-15.3 | negative | mock | Admin; the connections read fails, agents load     | 1. Open Connections                                | The agent rows show; an error "Repositories and boards could not be loaded." with "Retry" shows in the list              |
| TC-15.4 | state    | mock | Same as TC-15.2, then the read works               | 1. Press "Retry"                                   | The error disappears and the agent rows show with the rest                                                               |
| TC-15.5 | negative | mock | Admin; both reads fail                             | 1. Open Connections                                | The page error shows (not an empty list)                                                                                 |

#### BR-16: Empty state

| Case    | Type       | Env  | Given                                                   | Steps                                                         | Expected                                                                                                                          |
| ------- | ---------- | ---- | ------------------------------------------------------- | ------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------- |
| TC-16.1 | positive   | mock | Admin; no connectors                                    | 1. Open Connections                                           | One empty state "No connectors yet" with "Add a connector. Then pick this project's repository and board."; the "Add connector" button shows |
| TC-16.2 | permission | mock | Reader (holds connection:read and agent:read, no add permission); no connectors | 1. Open Connections                                           | The empty state shows; no "Add connector" button                                                                                  |
| TC-16.3 | boundary   | mock | Admin; only an agent row; filter "Repository" only on   | 1. Open the address with `?kind=repo`                         | The empty state reads "No repo connectors yet" style text for one kind (the spec copy "No <kind> connectors yet"), and the "Add connector" button shows |
| TC-16.4 | boundary   | mock | Admin; only an agent row; "Repository" and "Board" on   | 1. Open the address with `?kind=repo&kind=board`              | The empty state reads "No connectors of these kinds yet"                                                                          |

#### BR-17: Disabled or removed plugin

| Case    | Type     | Env   | Given                                                                      | Steps                                                       | Expected                                                                                           |
| ------- | -------- | ----- | -------------------------------------------------------------------------- | ----------------------------------------------------------- | -------------------------------------------------------------------------------------------------- |
| TC-17.1 | state    | local | A connector row of a plugin; the org then disables that plugin            | 1. Open Connections                                         | The row shows "Unavailable"; no Edit and no Reconnect action is offered                            |
| TC-17.2 | state    | local | An agent row of a plugin; the org then disables that plugin               | 1. Open Connections                                         | The agent row shows "Unavailable" and cannot be edited                                             |
| TC-17.3 | negative | local | Same as TC-17.1                                                            | 1. Press "Add connector"                                    | The disabled plugin is not in the choices                                                          |
| TC-17.4 | boundary | local | The org enabled no plugin                                                  | 1. Press "Add connector"                                    | The pane says "No plugins are available to connect."                                               |
| TC-17.5 | state    | local | A plugin disabled while the Add pane is open                               | 1. Open the pane 2. Disable the plugin 3. Reload the page   | After the load the plugin's rows show "Unavailable"                                                |
| TC-17.6 | state    | local | A platform admin disables the plugin for the whole platform                | 1. Open Connections as a project admin                      | Same as TC-17.1                                                                                    |

#### BR-18: Old Agents address

| Case    | Type       | Env  | Given                                        | Steps                                                         | Expected                                                                                      |
| ------- | ---------- | ---- | -------------------------------------------- | ------------------------------------------------------------- | --------------------------------------------------------------------------------------------- |
| TC-18.1 | positive   | mock | Admin                                        | 1. Open `/desk/agent` with no tab                             | Lands on Connections; no 404                                                                  |
| TC-18.2 | positive   | mock | Admin; an agent with id A1                   | 1. Open `/desk/agent?agent=A1`                                | Lands on Connections; the agent A1's edit form is open in the pane                            |
| TC-18.3 | positive   | mock | Admin                                        | 1. Open `/desk/agent?agent=new`                               | Lands on Connections; the Add connector choices are open                                      |
| TC-18.4 | positive   | mock | Admin                                        | 1. Open `/desk/agent?page=2`                                  | Lands on Connections; no 404                                                                  |
| TC-18.5 | negative   | mock | Admin                                        | 1. Open the side menu                                         | The menu has no "Agents" entry                                                                |
| TC-18.6 | negative   | mock | Admin                                        | 1. Open `/desk/agent?agent=` with an id that is not a uuid    | Lands on Connections; no pane; no error page                                                  |

#### BR-19: In-app links

| Case    | Type       | Env  | Given                                                              | Steps                                                                        | Expected                                                                   |
| ------- | ---------- | ---- | ------------------------------------------------------------------ | ---------------------------------------------------------------------------- | -------------------------------------------------------------------------- |
| TC-19.1 | navigation | mock | Admin; project list                                                | 1. Follow the project list link that used to open Agents                     | Lands on Connections                                                       |
| TC-19.2 | navigation | mock | Admin; two projects                                                | 1. Switch project from the switcher                                          | Lands on the other project's Connections where the switcher used to land on Agents |
| TC-19.3 | navigation | mock | Admin; the last step of creating a project                         | 1. Finish project creation                                                   | Lands on Connections                                                       |
| TC-19.4 | navigation | mock | Admin; the onboarding checklist shows the agent step               | 1. Follow the agent step link                                                | Lands on Connections                                                       |
| TC-19.5 | navigation | mock | Admin; a run detail with "Replace credential"                      | 1. Press "Replace credential"                                                | Lands on Connections with that agent's form open                           |
| TC-19.6 | navigation | mock | Admin; a connection with a health action                           | 1. Press the Open Connections action of a connection notice                  | Lands on Connections                                                       |

#### BR-20: Other destinations unchanged

| Case    | Type     | Env  | Given | Steps                              | Expected                                                      |
| ------- | -------- | ---- | ----- | ---------------------------------- | ------------------------------------------------------------- |
| TC-20.1 | positive | mock | Admin | 1. Open `/desk/agent?tab=github`   | The Repository and board destination shows as before          |
| TC-20.2 | positive | mock | Admin | 1. Open `/desk/agent?tab=limits`   | The Limits destination shows as before                        |
| TC-20.3 | positive | mock | Admin | 1. Open `/desk/agent?tab=danger`   | The Delete project destination shows as before                |
| TC-20.4 | positive | mock | Admin | 1. Open the side menu              | The three destinations (Repository and board, Limits, Delete project) are listed |

### Open questions

- Q1 (BR-12, TC-12.1, TC-12.2): the sources do not give the success message text. Until answered, the cases assert that a success message shows.
- Q2 (BR-15, TC-15.5): the sources do not give the page error's wording. Until answered, the case asserts the page error and no empty list.
- Q3 (BR-14, TC-14.4, TC-14.5): the API paths for the forged agent calls are not in the sources read. Until answered, the cases assert only a 403 from the project's agent list and create calls.
- Q4 (BR-11, TC-11.1): the agent credential form's field names are not stated in the sources read; the case asserts only that the agent form shows and no second provider picker.
- Q5 (BR-19, TC-19.1 to TC-19.6): the sources name the origins but not each origin's control label. Until answered, the cases name the control by purpose.
- Q6 (BR-16, TC-16.3): the "<kind>" word in "No <kind> connectors yet" is not specified (Agent, Repository, Board or lowercase). Until answered, the case asserts the sentence shape.
- Q7 (BR-9, TC-9.2, TC-9.3, BR-13, TC-13.6, TC-13.7): BR-9 and BR-13 are mock, but the roles that hold only one of `agent:update` and `connection:create` need seeded users; the sources do not say which mock persona has them. Until answered, the cases assert behaviour for a user with exactly those permissions.
