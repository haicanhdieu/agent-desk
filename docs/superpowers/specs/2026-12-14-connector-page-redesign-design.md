<!-- dev-plan: kind=spec id=connector-page-redesign rev=2 hash=d81f0dc46a8a source=issue#505 -->
# Connector page redesign design

Status: draft. Sensitive paths: none.
Source: issue #505

## Summary

The project Connections page shows its connections as a list, then an "Available plugins" grid with a Connect button on each card, and connecting opens a modal dialog. Every connection shows initials because all plugin manifests carry `logo: null`.

The page changes to the Agent page flow: the list of connections, an "Add connection" button, and a pane beside the list for adding. Reconnect uses the same pane. Each plugin manifest carries its real logo path data (simple-icons), so connections and plugin choices show their logo, and the pane header names the chosen connector with its logo. The change is web-only, plus logo data in the plugin manifests. There is no API, contract, schema or permission change.

## Business rules

Confirmed by the human at planning time.

### Goal

A project admin adds or reconnects a connector from a pane beside the list, the way they add an agent. Every connector shows its real logo in the list and in the pane's plugin choices.

### Actors

| Actor                                                    | May do                                                                                                                                       |
| -------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------- |
| Project admin (`connection:create`, project level)       | Sees Add connection, Reconnect, Disconnect, Configure webhook and Provider users.                                                            |
| Member or viewer (`connection:read` only)                | Sees the list with logos. No Add connection, no row actions.                                                                                 |
| Provider (outside party)                                 | Runs the redirect install and sends the person back to the page.                                                                             |

### Rules

Surface: UI (the Connections page, the Add connection button, the pane and the logos; no API, contract or route change is reached, so the page is the outermost surface).

| Id    | Category            | Rule                                                                                                                                                                                                                         |
| ----- | ------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| BR-1  | conditional-display | When a project has connections, a member opens Connections → sees one row per connection with the plugin's logo, name, account and health; there is no "Available plugins" grid.                                              |
| BR-2 | conditional-display | When a project has no connections, a member opens Connections → sees the empty state; an admin also sees the "Add connection" button on the description row, as when the list has connections. |
| BR-3  | permission          | When the viewer lacks `connection:create` on the project, they open Connections → see no Add connection button and no row actions.                                                                                           |
| BR-4 | navigation | When an admin selects Add connection, they see a pane beside the list titled "Add connection" (plugin choices step), with a Close control and the list still visible; below 1024px the pane replaces the list. |
| BR-5  | conditional-display | When the Add pane opens, the admin sees every installed plugin as a choice with its logo, name and what it is used for.                                                                                                      |
| BR-6 | navigation | When the admin picks a plugin, they see its method choice (only when it has two or more methods), then that method's fields with the help text and field errors it has today, and a Back control to the plugin choices; the pane header names the plugin (BR-21). |
| BR-7  | validation          | When the admin saves with a missing or refused field, they see the error on that field, nothing is saved, and the pane stays open with the other typed values.                                                               |
| BR-8  | state-transition    | When a form connect succeeds, the pane closes, the toast "Connected <name>." shows, and the new connection appears in the list with its logo.                                                                                |
| BR-9  | state-transition    | When a connect uses a redirect method, the admin goes to the provider and returns to Connections → sees the existing "Connected <name>." or "<name> was not connected" banner, with the list refreshed and the pane closed.  |
| BR-10 | feedback-state      | While a connect request is in flight, the admin sees the fields read only, and Close and Escape do not close the pane.                                                                                                       |
| BR-11 | navigation          | When the admin selects Close or presses Escape with no request in flight, the pane closes, nothing is saved and the list is unchanged.                                                                                       |
| BR-12 | navigation          | When the pane is open on a step (plugin choices, or a chosen plugin's method or fields) and the admin reloads the page or opens the same address, they see the pane open on the same step again; the browser Back closes it.                                                              |
| BR-13 | state-transition | When an admin selects Reconnect on a row (button or menu), they see the pane headed "Reconnect" with that plugin's logo and name (BR-21), opened on the saved method's fields, with no plugin choices. |
| BR-14 | state-transition    | When a reconnect succeeds, the pane closes, the toast "Connected <name>." shows, and the row's health returns to Working; when the saved credential differs from the stored one, the managed webhook is removed and the board returns to Polling, and the webhook secret is kept.                                                     |
| BR-15 | feedback-state      | When a connect fails as a whole (provider refused, unreachable, other), the admin sees the whole-form message in the pane and the pane stays open.                                                                           |
| BR-16 | feedback-state      | When the connections or plugins failed to load, the admin sees the load error with Retry and no Add connection button; while loading, skeleton rows.                                                                         |
| BR-17 | conditional-display | When no plugin is installed, the Add pane says no plugins are available to connect.                                                                                                                                          |
| BR-18 | conditional-display | When a plugin has no logo or its connection's plugin is no longer installed, its row and choice show initials in the same tile.                                                                                              |
| BR-19 | permission          | When a person without `connection:create` opens the address with `?add=`, they see the list and no pane; the connect calls answer 403, and another org or project answers 404, as today.                                     |
| BR-20 | state-transition    | When an admin selects Disconnect, Configure webhook or Provider users on a row, they see the same dialogs and pages as today.                                                                                                |
| BR-21 | conditional-display | When the admin has picked a plugin in the Add pane (method step, fields, saving, error), they see the pane header "Add connection · <logo> <name>" with the plugin's logo (initials when it has none) and its display name; in Reconnect the header reads "Reconnect <logo> <name>"; the plugin choices step keeps the plain "Add connection" title. |
| BR-22 | conditional-display | When an admin opens Connections with the list ready, they see the description line on the left and the Add connection button on the right of the same row, under the title-only page header; the button is not shown while loading, on a load error, or without `connection:create`. |

### Not observable

- Moving the connect form out of the dialog into the pane and deleting the card grid: no user sees the move itself; its effect is covered by BR-1, BR-6 and BR-13.
- Plugin manifests carrying logo data: the effect is BR-1 and BR-5.
- API, contract and permission definitions do not change.

### States

- Connection health (working, needs_reconnect, unavailable) is unchanged.
- Pane: closed, choose plugin, method (only if the plugin has two or more methods), fields, saving, then closed on success or Close.
- Reconnect starts at the fields.
- Back (Add only) goes from the method or fields step to the plugin choices.
- Forbidden: closing the pane while saving.

### Limits and validation

No new input. Field formats and limits are each plugin's (`apps/web/src/features/connections/connect.form.ts`, moved with the form from `apps/web/src/components/ConnectDialog.tsx`).

### Edge cases

- `?add=` for a viewer without `connection:create`: no pane (BR-19).
- Reconnect on a connection whose plugin is gone: not offered, as today.
- A redirect connect leaves the page; the pane is closed on return (BR-9).
- A second connection to an already connected plugin is allowed.
- Opening Add while Reconnect is open switches to Add with empty fields.
- The secret is cleared when a request fails.

### Tenancy and permission

Unchanged. `connection:read` on the project for the page; `connection:create` on the project for Add and Reconnect (and Disconnect); `connection-user-mapping:read` for Provider users. The tenant comes from the session; another org or project answers 404. Hiding Add is not authorization; the API stays the authority (ADR-0104, ADR-0105).

### Lifecycle, compatibility and side effects

- No data lifecycle change.
- The "Available plugins" grid and its Connect buttons go away. The Connect and Reconnect dialog becomes the pane.
- Existing e2e specs that click a card Connect or the Reconnect dialog must be rewritten (see Testing).
- Trello and Jira help and error texts stay (`docs/superpowers/specs/2026-12-14-jira-connector-parity-design.md` BR-1 to BR-7, `docs/superpowers/specs/2026-12-12-trello-connect-flow-design.md`).
- `?connected=` and `?connectError=` work as before.
- Connections show real logos where they showed initials.
- Side effects are unchanged: the toast "Connected <name>." and the return banners.
- Provider-agnostic: names, logos and flows come from `ProviderDto`, never a provider id (ADR-0101; `apps/web/src/provider-agnostic.test.ts`). The logo is plugin SVG path data, never markup (`packages/plugin-sdk/src/manifest.ts`); account names are rendered as text.

### Out of scope

None stated. Agent call: Disconnect, Configure webhook and Provider users stay as today (business: only add and reconnect were asked for).

## Architecture

Confirmed by the human at planning time.

### Overview

```mermaid
flowchart LR
    subgraph plugins["Plugins"]
        MAN["plugin manifests (plugins/github, gitlab, jira, trello)"]:::changed
    end
    subgraph web["apps/web"]
        ROUTE["connections route + ?add= / ?reconnect= (apps/web)"]:::changed
        SCREEN["ProjectConnections screen (apps/web)"]:::changed
        LIST["ConnectionList (apps/web)"]:::new
        PICK["ConnectorPicker (apps/web)"]:::new
        PANE["ConnectPane, renamed from ConnectDialog (apps/web)"]:::changed
        MARK["ProviderMark (apps/web)"]
    end
    API["existing API: providers, project connections, connect (apps/api)"]
    MAN -->|"logo path data in ProviderDto"| API
    API -->|"providers, connections"| ROUTE
    ROUTE --> SCREEN
    SCREEN --> LIST
    SCREEN --> PANE
    PANE --> PICK
    LIST --> MARK
    PICK --> MARK
    PANE -->|"existing connect calls"| API
    classDef new fill:#cfe8cf,stroke:#2d6a2d
    classDef changed fill:#fff0c2,stroke:#a07800
```

Web-only change plus logo data in four plugin manifests (AGENTS rule 2; `docs/conventions/frontend.md`). Nothing changes in `packages/contracts`, `packages/db`, `packages/core`, `apps/api`, `apps/worker` or the runner. The Agent page pattern is followed: list plus Add button plus a right pane beside the list (`AgentPane`, `.shellSplitMain`, `?agent=`; `apps/web/src/screens/DeskAgent.tsx`, `features/desk/agent.pane.ts`), not the ds `Drawer` (the 280px menu drawer).

### Data model

Migration: No schema change.

No entity is new or changed. `ProviderDto` already carries `logo` (the plugin-sdk manifest `logo`), so it already reaches the web.

RLS: unchanged.

### API

No new or changed endpoint. The existing routes are reused: providers, project connections and connect. Permissions are unchanged: `connection:read` (page), `connection:create` (Add, reconnect, disconnect), `connection-user-mapping:read`. The web only shows or hides; the API stays the authority. No WebSocket or webhook change.

Naming: every path follows `docs/conventions/backend.md` §12 (no path is added; the existing paths are kept as they are).

### Folder structure

```text
apps/web/
├── src/
│   ├── provider-agnostic.test.ts              # M  file list: ConnectDialog renamed to ConnectPane, plus the new components
│   ├── app/routes/
│   │   └── o.$org.p.$project.desk.connections.tsx   # M  Zod search params `add`, `reconnect`; replaces local dialog state for add and reconnect
│   ├── features/connections/
│   │   └── connections.route.test.tsx         # M  ?add= and ?reconnect= validation, open and close, reload, viewer
│   ├── components/
│   │   ├── ConnectDialog.tsx                  # R ConnectDialog.tsx → ConnectPane.tsx (SidePane shell, provider step, form body moved over)
│   │   ├── ConnectDialog.module.css           # R ConnectDialog.module.css → ConnectPane.module.css
│   │   ├── ConnectDialog.stories.tsx          # R ConnectDialog.stories.tsx → ConnectPane.stories.tsx (adds the provider step)
│   │   ├── ConnectDialog.test.tsx             # R ConnectDialog.test.tsx → ConnectPane.test.tsx (cases ported)
│   │   ├── ConnectionList.tsx                 # A  head text, Add connection button, loading, empty, error, rows
│   │   ├── ConnectionList.module.css          # A  list styles
│   │   ├── ConnectionList.stories.tsx         # A  loading, empty, error, ready, read only
│   │   ├── ConnectionList.test.tsx            # A  list states, Add visibility
│   │   ├── ConnectorPicker.tsx                # A  plugin choices with logo, name, use
│   │   ├── ConnectorPicker.module.css         # A  picker styles
│   │   ├── ConnectorPicker.stories.tsx        # A  default, selected, none installed, long name
│   │   ├── ConnectorPicker.test.tsx           # A  choices, none installed
│   │   ├── SidePane.tsx                       # M  `title` becomes `ReactNode` (was `string`), backward compatible
│   │   ├── SidePane.stories.tsx               # M  a story case with a `ReactNode` title
│   │   ├── SidePane.test.tsx                  # A  a `ReactNode` title renders
│   │   ├── CapabilityChips.tsx                # M  chips style comes from its own CSS module
│   │   ├── CapabilityChips.module.css         # A  chips style moved out of ProviderCard.module.css
│   │   ├── ConnectionRow.stories.tsx          # M  logo and no-logo rows
│   │   ├── ConnectionRow.test.tsx             # M  logo and initials
│   │   ├── ProviderCard.tsx                   # D
│   │   ├── ProviderCard.module.css            # D
│   │   └── ProviderCard.stories.tsx           # D
│   ├── screens/
│   │   ├── ProjectConnections.tsx             # M  Agent page layout: list, Add button, pane; no Available plugins grid
│   │   ├── connections.stories.tsx            # M  pane-open stories replace the modal-based ones
│   │   ├── storyIds.ts                        # M  `screenStories` entries for the new pane stories, old modal ones removed
│   │   └── Screens.module.css                 # M  split-pane rules for the connections page
│   └── mocks/dto/
│       └── providers.ts                       # M  one fixture with logo path data, one with null
└── e2e/
    ├── mock/
    │   ├── project-connections.spec.ts        # M  rewritten for the list, Add and pane
    │   ├── connect-methods.spec.ts            # M  rewritten for the pane
    │   ├── connect-provider-help.spec.ts      # M  rewritten for the pane
    │   ├── jira-connect.spec.ts               # M  rewritten for the pane
    │   ├── connections-unavailable.spec.ts    # M  rewritten for the pane
    │   └── managed-webhook.spec.ts            # M  rewritten for the pane
    └── local/
        └── connections.spec.ts                # M  TC-1.x and TC-2.x use the Add pane
plugins/
├── github/
│   ├── src/manifest.ts                        # M  logo {viewBox, paths}
│   └── test/contract.test.ts                  # M  logo parses and is path data only
├── gitlab/
│   ├── src/manifest.ts                        # M  logo {viewBox, paths}
│   └── test/contract.test.ts                  # M  logo parses and is path data only
├── jira/
│   ├── src/manifest.ts                        # M  logo {viewBox, paths}
│   └── test/contract.test.ts                  # M  logo parses and is path data only
└── trello/
    ├── src/manifest.ts                        # M  logo {viewBox, paths}
    └── test/contract.test.ts                  # M  logo parses and is path data only
```

`plugins/fake/src/manifest.ts` is not changed: `fake` keeps `logo: null` so the initials fallback stays covered.

### Third-party libraries

| Library | New or existing | Used for | Approval |
| ------- | --------------- | -------- | -------- |
| None    | existing: `ProviderMark`, ds components, `SidePane` styles | Logo drawing, pane, list | existing |

### Services and integrations

| Service | New or existing | How it is used |
| ------- | --------------- | -------------- |
| Existing providers, project connections and connect API routes | existing | Reused unchanged by the list and the pane. |

### Configuration

No config change.

### Other decisions

- Follows: web-only change; files in `apps/web` and the four plugin manifests.
- Follows the human (T1): split pane beside the list like Add agent, not an overlay.
- Follows the human (T2 and Gate P2 change 1): logo path data goes into the plugin manifests (`logo` `{viewBox, paths}`, schema in `packages/plugin-sdk/src/manifest.ts`); the logos are public. The GitHub, GitLab, Jira and Trello logos are one path each, `viewBox` `0 0 24 24`, plain `{viewBox, paths}` data from simple-icons 13.21.0 (CC0 data), `https://cdn.jsdelivr.net/npm/simple-icons@13.21.0/icons/<name>.svg`. The same data goes into the four plugin manifests, with the source cited in a comment. `fake` stays null. The web stays provider-agnostic (no web-side table). The data must pass `drawableLogo` (plain path commands only).
- Follows the human (T3): pane state is in the URL. `?add=new` opens the plugin choices; `?add=<providerId>` opens that provider's step. `add` and `reconnect` are Zod search params on `ConnectionsSearch`, a bad value reads as closed. Closing removes them and keeps `connected` and `connectError`. Typed values and secrets are never put in the URL, so they are not kept across a reload; the step is kept (`?add=new` the plugin choices, `?add=<providerId>` that plugin's step).
- Follows the human (T4): Reconnect uses the pane. `ConnectDialog` is renamed `ConnectPane` (`git mv`; its body logic moves unchanged), so there is no shared `ConnectForm` extraction. Disconnect and Configure webhook stay dialogs.
- Agent call: the pane reuses the existing split-main layout (`.shellSplitMain`), stacking below 1024px as the Agent page does (architecture: to be "similar to the Agent page").
- Agent call: `?reconnect=<connectionId>` is the second param, so one URL mechanism serves Add and Reconnect (architecture and ui-ux: Reconnect needs a connection id, `add` names a new one).
- Agent call: the provider picker step replaces the "Available plugins" grid, and `ProviderCard` is deleted (architecture: it is unused after the change).
- Agent call: logo path data is copied once as one-colour path data, as `ds/providerLogos.ts` does, with the source cited in a comment; it is a copy of public data, not a dependency (architecture).
- Agent call: new mock fixtures in `mocks/dto/providers.ts` carry one logo with paths and one null (architecture and testing: covers both BR-1 and BR-18).
- Agent call: no ADR edit. ADR-0105 does not mention logos (checked, no match); ADR-0101 is unaffected (architecture: no stated rule changes).
- Sensitive paths: none. No events, workflows or workers. Secrets: the existing connect form flow is unchanged (secret fields are never prefilled).

## UI and Storybook

Screens and components this changes:

- `ProjectConnections` screen: the Agent page layout. The page header holds the title only. The list head is one row: the page description line on the left and the Add connection button on the right, as on the Agent page (Gate P2 change 1). Add shows only on the ready list and only with `connection:create`; it is not in the head while loading or on the error state. States: loading (skeleton rows with a 32px mark block, as `AgentList`), empty (the same Add connection button on the description row, only when the viewer can manage; no separate empty-state action), error (`RouteLoadError` kept, with Retry), ready; per-row health states (working, needs reconnect, unavailable) are already drawn.
- New `ConnectionList` (mirrors `AgentList`): head text, Add connection button, scroll region, loading, empty, error, read-only.
- New `ConnectorPicker`: a radio-card group fed by `ProviderDto[]` using `ProviderMark`, with `CapabilityChips` on its cards. States: default, selected, none installed (empty message), long name. Not a widening of `ProviderPicker` (its options carry agent-kind logo keys).
- `SidePane` (existing): `title` is `ReactNode` instead of `string`, backward compatible, so the pane header can hold a logo.
- `CapabilityChips` (existing): its chip styles move to `CapabilityChips.module.css` because `ProviderCard.module.css` is deleted.
- `ConnectPane` (renamed from `ConnectDialog`, on `SidePane`, 560px right column; props: `mode`, `providers`, a nullable `provider`, `onPick`, optional `onBack`; the `open` prop is dropped because the route owns it; Escape is handled in the pane and does nothing while saving): states provider step, method step, fields, saving (fields read only, cannot close), field errors, form error, provider unreachable, redirecting ("Connecting..."), the reconnect note for a managed webhook, no providers installed.
- `ConnectionRow` is reused with its content and menu kept; it shows real logos.
- `ProviderCard` and the "Available plugins" section are removed.
- Permission states: no `connection:read` is the route's existing no-access view; no `connection:create` means no Add button, no row actions and no pane.
- No new ds primitive.

User flows:

- Add: Add connection (on the description row of the list head) → the pane opens on "Choose a connection" with the plugin choices → picking a plugin card moves on at once, with no Continue → method choice (only when the plugin has two or more methods) → fields → Save. For a redirect method: Continue to the provider, then return with the `?connected=` or `?connectError=` banner. A form method closes the pane with the toast.
- Back: from the method or fields step to the plugin choices, on Add only. On Add the footer shows Back (chevron-left) in place of Cancel; Reconnect shows Cancel. The method choice keeps its Continue button.
- Reconnect (row button or row menu): the pane opens on the saved method's fields, with no plugin step. Its header reads "Reconnect <mark> <displayName>" (see Copy).
- Failure: field errors under the fields; a whole-request `Banner` with the Request ID; secrets cleared and the other text kept (the existing `ConnectDialog` behaviour moved as is).
- Close: the Close button or Escape, unless saving; focus returns to the Add button or the row button that opened it.
- Unchanged: Disconnect and Configure webhook stay dialogs; Provider users stays a row menu item.
- Layout: desktop pane is a 560px right column beside the list; the list scrolls inside its own region. Below 1024px the pane replaces the list under the pinned header (the list is hidden, not removed, so focus can return); below 640px the pane is full width with 16px gutters. New CSS rules mirror the `.agentPanel` and `.shellSplitMain[data-pane-open]` ones in `screens/Screens.module.css`. Tokens only.
- Accessibility: the pane is an `aside` labelled by its title; on open, focus goes to the first plugin choice (Add) or the first field (Reconnect); Close has an `aria-label`; the picker is a `fieldset` with a legend; logos are decorative (`aria-hidden`, the name is always beside them); status is not shown by colour alone.

Copy:

- Add button and pane title: "Add connection".
- Pane header once a plugin is picked (Gate P2 change 2): Add reads "Add connection · <mark> <displayName>"; Reconnect reads "Reconnect <mark> <displayName>". The mark is `ProviderMark` size `sm` (initials when the plugin has no logo); the name is `provider.displayName`; the "·" is hidden from screen readers; the accessible names are "Add connection GitHub" and "Reconnect GitHub"; long names wrap. The plugin choices step keeps the plain title "Add connection". The header does not change between the method and fields steps.
- Picker cards show the Repository and Board capability chips as what the plugin is used for.
- Plugin step legend "Connection", with the helper line "Pick what to connect to this project."
- Empty state: the title is kept; the body changes to "Add a connection. Then pick this project's repository and board." because the old body points to a grid that no longer exists.
- The page header is the title "Connections" only; the description line "Plugins this project is connected to. Pick the repository and board from them on Repository and board." now sits in the list head (the second sentence is hidden on a phone).
- Toast "Connected <name>.", the return banners, row copy, health text, dialogs and help texts are unchanged.

Next stories: `apps/web/design/next-stories/connector-page-redesign/`: 120 stories, approved by the human at planning time. They show the new or changed pieces below; every other story is an unchanged clone.

- `Components/ConnectPane#PluginStep`, `#HeaderMethodStepLogo`, `#HeaderFieldsStepLogo`, `#HeaderMethodStepInitials`, `#HeaderFieldsStepInitials`, `#NoPluginsInstalled`, `#Reconnect`: the plugin step, the new pane header with logo or initials on each later step, and the Reconnect header. The remaining `Components/ConnectPane` stories (`#Fields`, `#MethodChoice`, `#FieldErrors`, `#Saving`, the App, Jira and other field states) are the old `ConnectDialog` states moved into the pane.
- `Components/ConnectionList#Ready`, `#Loading`, `#Empty`, `#EmptyReadOnly`, `#LoadError`, `#ReadOnly`, `#PluginRemoved`: the list head row with description left and Add right, and the list states.
- `Components/ConnectorPicker#Default`, `#Selected`, `#NoneInstalled`, `#LongName`.
- `Components/ConnectionRow#WithLogo`, `#WithoutLogo`.
- `Screens/Connections#ProjectConnectionsAddPicker`, `#ProjectConnectionsAddPickerNone`, `#ProjectConnectionsLogos`, `#ProjectConnectionsPhonePane`, `#ProjectConnectionsReadOnly`, `#ProjectConnectionsEmptyReadOnly`, `#ProjectConnectionsConnectMethod`, `#ProjectConnectionsConnectFields`, `#ProjectConnectionsReconnectFields`: the page with the pane open on each step, the logos, and the phone width.
- The other `Screens/Connections#ProjectConnections*` stories (the GitLab, Jira, disconnect, webhook and error states) are unchanged clones, or the old dialog states drawn in the pane.

The full list is in the next-stories folder's `manifest.json` and stories.

**Blocker: stories first.** The plan's first task promotes the next stories into `apps/web/src`; before it is done, no task that implements this UI in `apps/web/src/{app,features}` or wires it to data starts. No UI implementation work begins until that is done. The promotion also removes the modal-based `Components/ConnectDialog` and `Components/ProviderCard` stories, and `screens/storyIds.ts` `screenStories` lists the new pane stories.

## Testing

Confirmed by the human at planning time.

| Rule  | Behaviour                                                                | Layer                          | Where the test lives                                                                                                                             | E2E env      |
| ----- | ------------------------------------------------------------------------ | ------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------ | ------------ |
| BR-1  | Rows with logos, no Available plugins grid                               | component/story, e2e           | `ConnectionList.test.tsx`, `ConnectionRow.test.tsx`; `apps/web/e2e/mock/project-connections.spec.ts`                                              | mock         |
| BR-2  | Empty state and Add button on the description row                        | component/story, e2e           | `ConnectionList.test.tsx`; `project-connections.spec.ts` (Add is on the description row of an empty ready list too)                            | mock         |
| BR-3  | No Add and no row actions without `connection:create`                    | component/story, e2e           | `ConnectionList.test.tsx`; mock spec with a read-only role; local `apps/web/e2e/local/connections-sync-access.spec.ts` TC-3.x (existing, kept)    | mock + local |
| BR-4  | Pane beside the list, Close, replaces the list below 1024px              | component/story, e2e           | `ConnectPane.test.tsx`; mock spec at desktop and 390px width                                                                                     | mock         |
| BR-5  | Plugin choices with logo, name and use                                   | component/story, e2e           | `ConnectorPicker.test.tsx`; `project-connections.spec.ts`                                                                                        | mock         |
| BR-6  | Method step, fields, help text, Back                                     | component/story, e2e           | `ConnectPane.test.tsx` (ported); `connect-methods.spec.ts`, `connect-provider-help.spec.ts`, `jira-connect.spec.ts`                               | mock         |
| BR-7  | Field errors, values kept                                                | component/story, e2e           | `ConnectPane.test.tsx`; mock spec; local `connections.spec.ts` TC-2.3                                                                            | mock + local |
| BR-8  | Form connect success                                                     | component/story, e2e           | `ConnectPane.test.tsx`, `connections.route.test.tsx`; mock spec; local `connections.spec.ts` TC-2.2                                               | mock + local |
| BR-9  | Redirect return banner, list refreshed, pane closed                      | integration (route), e2e       | `connections.route.test.tsx` (`?connected`, `?connectError`); mock spec; local `connections.spec.ts` TC-2.1                                       | mock + local |
| BR-10 | Saving makes fields read only; Close and Escape blocked                  | component/story, e2e           | `ConnectPane.test.tsx`; mock spec with a held response                                                                                           | mock         |
| BR-11 | Close and Escape close the pane                                          | component/story, e2e           | `ConnectPane.test.tsx`; mock spec                                                                                                                | mock         |
| BR-12 | Reload keeps the same step, browser Back closes it                       | integration (route), e2e       | `connections.route.test.tsx` (bare `?add=`, `?add=<known id>` fields step, `?add=<unknown id>` stays closed and the plain list shows); mock spec: reload on plugin choices stays there, reload on a plugin's fields step stays there, opening an unknown `?add=` id shows the plain list, Back closes | mock         |
| BR-13 | Reconnect opens the pane at the fields                                   | component/story, integration   | `ConnectPane.test.tsx`, `connections.route.test.tsx`; mock spec                                                                                  | mock         |
| BR-14 | Reconnect success, health Working, webhook kept                          | component/story, e2e           | `ConnectPane.test.tsx`; mock spec, `managed-webhook.spec.ts`; local `apps/web/e2e/local/connection-health.spec.ts`                                 | mock + local |
| BR-15 | Whole-form failure                                                       | component/story, e2e           | `ConnectPane.test.tsx`; `connections-unavailable.spec.ts`; local `connections.spec.ts` TC-2.4                                                     | mock + local |
| BR-16 | Load error with Retry, skeleton, no Add                                  | component/story, e2e           | `ConnectionList.test.tsx`; mock spec                                                                                                             | mock         |
| BR-17 | No plugins installed message                                             | component/story, e2e           | `ConnectorPicker.test.tsx`; mock spec                                                                                                            | mock         |
| BR-18 | Initials when no logo or plugin gone                                     | component/story, e2e           | `ProviderMark.test.tsx`, `ConnectionRow.test.tsx`; mock spec with a null-logo provider                                                           | mock         |
| BR-19 | Viewer with `?add=` sees no pane; API 403 and 404 as today               | integration (route), e2e       | `connections.route.test.tsx`; mock spec; API 403 and 404 stay in local TC-3.x                                                                    | mock + local |
| BR-20 | Disconnect, Configure webhook, Provider users unchanged                  | component/story, e2e           | existing component tests kept; mock spec regression case                                                                                         | mock         |
| BR-21 | Pane header with logo and name after the pick and on Reconnect; plain title on the plugin choices | component/story, e2e | `ConnectPane.test.tsx` (title as `ReactNode`: logo and name on the method and fields steps and on Reconnect, plain "Add connection" on the choices, logo decorative with the name present), `SidePane.test.tsx`; mock spec: pick a plugin, the header shows logo and name on the method and fields steps; Reconnect shows logo and name; the choices step shows the plain title | mock |
| BR-22 | Add on the description row, ready list only, with `connection:create` | component/story, e2e | `ConnectionList.test.tsx` (present when ready with create, in the head row; absent while loading, on a load error, and read only); mock spec: Add on the description row, absent during loading (held response), on a load error, and for a read-only role | mock |
| —     | Each plugin manifest logo parses and is path data only (not observable)  | unit                           | `plugins/{github,gitlab,jira,trello}/test/contract.test.ts`, plugin-sdk `LogoPathSchema` and `drawableLogo` tests (existing)                       | —            |
| —     | Web file list keeps provider names out (not observable)                  | unit                           | `apps/web/src/provider-agnostic.test.ts` (file list renamed to `ConnectPane`, plus the new components)                                            | —            |

Plus: the route test checks that a bad `?add=` or `?reconnect=` value reads as closed.

### Not provable by e2e

- Manifest logo data shape (path data only, never markup): no user sees the check; proven at unit layer by the plugin `contract.test.ts` files and the plugin-sdk schema tests.
- Web provider-agnostic file list: proven at unit layer by `provider-agnostic.test.ts`.
- Real redirect connect with a provider: stays in the local e2e with the fake provider (`connections.spec.ts` TC-2.1); mock e2e covers only the return banner.

### Fakes and fixtures

- `apps/web/src/mocks/dto/providers.ts`: existing, gains one provider with logo path data and keeps one with null; `contract.test.ts` parses them.
- No new network fake. MSW (`mocks/msw/connections.ts`) and the fake provider are reused.

### Security tests

- No API, route or permission change, so no new API access test. The existing local `connection:read` and `connection:create` access tests (TC-3.x) are kept and not weakened.
- UI-only: a test that a read-only holder sees no Add connection button and no pane, including with `?add=` in the address (BR-3, BR-19); the API stays the authority.
- Logo data is path data only, never markup (plugin `contract.test.ts` files, `drawableLogo` test).
- An unknown or odd `?add=` id keeps the pane closed, makes no connect request, and is never used as markup, a query or a request path (`connections.route.test.tsx`).
- The secret is cleared after a failed attempt (`ConnectPane.test.tsx`, ported).

### Coverage risks

- The web package floor and the plugin package floors: the ported `ConnectDialog.test.tsx` cases keep the pane covered, and new `ConnectionList` and `ConnectorPicker` tests cover the new code. No threshold change.
- `SidePane` `title` as `ReactNode` and the pane header (BR-21) are covered by `ConnectPane.test.tsx` and `SidePane.test.tsx`; the `CapabilityChips` style move by the `ConnectorPicker` and `ConnectPane` story smoke and axe tests.
- The list head row (BR-22) is covered by `ConnectionList.test.tsx`.
- `ProviderCard` deletion removes its tests and stories along with its code.
- Stories need the smoke and axe tests (`stories.smoke.test.tsx`), and `coverage.test.ts` requires a screen story.
- Determinism: no sleeps; pane and focus are awaited with `findBy` and `expect`; redirect connect uses the location, not timers.

## Agent calls

- Agent call: Disconnect, Configure webhook and Provider users stay as today (business: only add and reconnect were asked for).
- Agent call: button and pane title are "Add connection" (business and ui-ux: the UI and nav say Connections, so "connection" is kept although the requirement says "connector").
- Agent call: Back goes from the method or fields step to the plugin choices on Add only (business and ui-ux: a person who picked the wrong plugin needs a way back).
- Agent call: a viewer opening `?add=` sees the list and no pane (business: Add needs `connection:create`).
- Agent call: two search params, `add` and `reconnect` (architecture and ui-ux: Reconnect needs a connection id).
- Agent call: the pane reuses the existing split-main layout and stacks below 1024px (architecture: matches the Agent page).
- Agent call: the plugin picker replaces the "Available plugins" grid and `ProviderCard` is deleted (architecture: unused afterwards).
- Agent call: new small `ConnectorPicker`, not a widening of `ProviderPicker` (ui-ux: its options carry agent-kind logo keys).
- Agent call: no new ds primitive and no dependency (ui-ux).
- Agent call: the empty state keeps its title and its body changes (ui-ux: the body points to a grid that no longer exists).
- Agent call: no `Pagination` on the connections list (ui-ux: the connections API returns the whole list and no contract change was requested).
- Agent call: logo path data is copied once as one-colour data with the source cited in a comment (architecture: a copy of public data, not a dependency).
- Agent call: `plugins/fake` keeps `logo: null` (architecture: it covers the initials fallback).
- Agent call: mock fixtures get one provider with logo path data and one with null (architecture and testing).
- Agent call: no ADR edit (architecture: ADR-0105 does not state logos; verified against the file).

## Open questions

- Pagination: `docs/conventions/frontend.md` §3 asks for pagination on data lists and this list has none (see the Agent call above). Human to confirm this is acceptable.

## E2E requirements

These rules are requirements. Each is what a user can see at the UI (the Connections page, the Add connection button, the pane and the logos; no API, contract or route change is reached, so the page is the outermost surface); the feature is done when every case below passes as an e2e spec. Derived from this spec's business rules and the Jira and Trello connect specs (`docs/superpowers/specs/2026-12-14-jira-connector-parity-design.md`, `docs/superpowers/specs/2026-12-12-trello-connect-flow-design.md`) for the help and error texts, not from the code.

### Rules

| Id    | Category            | Rule                                                                                                                                                                                                                         | Source                          |
| ----- | ------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------- |
| BR-1  | conditional-display | When a project has connections, a member opens Connections → sees one row per connection with the plugin's logo, name, account and health; there is no "Available plugins" grid.                                              | spec ## Business rules > Rules  |
| BR-2  | conditional-display | When a project has no connections, a member opens Connections → sees the empty state; an admin also sees the "Add connection" button on the description row, as when the list has connections.                                | spec ## Business rules > Rules  |
| BR-3  | permission          | When the viewer lacks `connection:create` on the project, they open Connections → see no Add connection button and no row actions.                                                                                           | spec ## Business rules > Rules  |
| BR-4  | navigation          | When an admin selects Add connection, they see a pane beside the list titled "Add connection" (plugin choices step), with a Close control and the list still visible; below 1024px the pane replaces the list.                | spec ## Business rules > Rules  |
| BR-5  | conditional-display | When the Add pane opens, the admin sees every installed plugin as a choice with its logo, name and what it is used for.                                                                                                      | spec ## Business rules > Rules  |
| BR-6  | navigation          | When the admin picks a plugin, they see its method choice (only when it has two or more methods), then that method's fields with the help text and field errors it has today, and a Back control to the plugin choices; the pane header names the plugin (BR-21). | spec ## Business rules > Rules  |
| BR-7  | validation          | When the admin saves with a missing or refused field, they see the error on that field, nothing is saved, and the pane stays open with the other typed values.                                                               | spec ## Business rules > Rules  |
| BR-8  | state-transition    | When a form connect succeeds, the pane closes, the toast "Connected <name>." shows, and the new connection appears in the list with its logo.                                                                                | spec ## Business rules > Rules  |
| BR-9  | state-transition    | When a connect uses a redirect method, the admin goes to the provider and returns to Connections → sees the existing "Connected <name>." or "<name> was not connected" banner, with the list refreshed and the pane closed.  | spec ## Business rules > Rules  |
| BR-10 | feedback-state      | While a connect request is in flight, the admin sees the fields read only, and Close and Escape do not close the pane.                                                                                                       | spec ## Business rules > Rules  |
| BR-11 | navigation          | When the admin selects Close or presses Escape with no request in flight, the pane closes, nothing is saved and the list is unchanged.                                                                                       | spec ## Business rules > Rules  |
| BR-12 | navigation          | When the pane is open on a step (plugin choices, or a chosen plugin's method or fields) and the admin reloads the page or opens the same address, they see the pane open on the same step again; the browser Back closes it. | spec ## Business rules > Rules  |
| BR-13 | state-transition    | When an admin selects Reconnect on a row (button or menu), they see the pane headed "Reconnect" with that plugin's logo and name (BR-21), opened on the saved method's fields, with no plugin choices.                        | spec ## Business rules > Rules  |
| BR-14 | state-transition    | When a reconnect succeeds, the pane closes, the toast "Connected <name>." shows, and the row's health returns to Working; when the saved credential differs from the stored one, the managed webhook is removed and the board returns to Polling, and the webhook secret is kept.                                                     | spec ## Business rules > Rules  |
| BR-15 | feedback-state      | When a connect fails as a whole (provider refused, unreachable, other), the admin sees the whole-form message in the pane and the pane stays open.                                                                           | spec ## Business rules > Rules  |
| BR-16 | feedback-state      | When the connections or plugins failed to load, the admin sees the load error with Retry and no Add connection button; while loading, skeleton rows.                                                                         | spec ## Business rules > Rules  |
| BR-17 | conditional-display | When no plugin is installed, the Add pane says no plugins are available to connect.                                                                                                                                          | spec ## Business rules > Rules  |
| BR-18 | conditional-display | When a plugin has no logo or its connection's plugin is no longer installed, its row and choice show initials in the same tile.                                                                                              | spec ## Business rules > Rules  |
| BR-19 | permission          | When a person without `connection:create` opens the address with `?add=`, they see the list and no pane; the connect calls answer 403, and another org or project answers 404, as today.                                     | spec ## Business rules > Rules  |
| BR-20 | state-transition    | When an admin selects Disconnect, Configure webhook or Provider users on a row, they see the same dialogs and pages as today.                                                                                                | spec ## Business rules > Rules  |
| BR-21 | conditional-display | When the admin has picked a plugin in the Add pane (method step, fields, saving, error), they see the pane header "Add connection · <logo> <name>" with the plugin's logo (initials when it has none) and its display name; in Reconnect the header reads "Reconnect <logo> <name>"; the plugin choices step keeps the plain "Add connection" title. | spec ## Business rules > Rules  |
| BR-22 | conditional-display | When an admin opens Connections with the list ready, they see the description line on the left and the Add connection button on the right of the same row, under the title-only page header; the button is not shown while loading, on a load error, or without `connection:create`. | spec ## Business rules > Rules  |

### Test cases

Fixtures used below: "GitHub-like plugin" is a mock plugin with a logo and one method; "Jira-like plugin" has two or more methods; "no-logo plugin" is the mock provider with `logo: null` (spec ## Testing, Fakes and fixtures). Control labels not stated by a source are described by role (see Open questions).

#### BR-1: Rows with logos, no plugins grid

| Case   | Type     | Env  | Given                                                                                       | Steps                                                         | Expected                                                                                                                                                  |
| ------ | -------- | ---- | ------------------------------------------------------------------------------------------- | ------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------- |
| TC-1.1 | positive | mock | Signed in as a member; the project has two connections whose plugins have logos             | 1. Open the project's Connections page.                       | Two rows, one per connection, each showing the plugin's logo, plugin name, account and health. No "Available plugins" heading and no Connect card is shown. |
| TC-1.2 | boundary | mock | Signed in as a member; the project has exactly one connection                               | 1. Open the project's Connections page.                       | Exactly one row with logo, name, account and health; no "Available plugins" grid.                                                                          |

#### BR-2: Empty state and Add on the description row

| Case   | Type       | Env  | Given                                              | Steps                                    | Expected                                                                                                                                                             |
| ------ | ---------- | ---- | -------------------------------------------------- | ---------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| TC-2.1 | positive   | mock | Signed in as an admin; the project has no connections | 1. Open Connections.                  | The empty state shows with the body "Add a connection. Then pick this project's repository and board."; the "Add connection" button is on the description row.      |
| TC-2.2 | permission | mock | Signed in as a member (read only); no connections  | 1. Open Connections.                     | The empty state shows; there is no "Add connection" button.                                                                                                          |
| TC-2.3 | state      | mock | Signed in as an admin; one connection exists        | 1. Open Connections. 2. Look at the description row. | The "Add connection" button is on the same description row as when the list was empty (TC-2.1), with the list shown below.                                 |

#### BR-3: No Add and no row actions without connection:create

| Case   | Type       | Env   | Given                                                                      | Steps                                    | Expected                                                                                          |
| ------ | ---------- | ----- | -------------------------------------------------------------------------- | ---------------------------------------- | ------------------------------------------------------------------------------------------------- |
| TC-3.1 | permission | mock  | Signed in as a member with `connection:read` only; the project has a connection | 1. Open Connections.               | The row shows with its logo; no "Add connection" button; no Reconnect button; no row menu actions. |
| TC-3.2 | permission | mock  | Signed in as an admin with `connection:create`; the same connection        | 1. Open Connections.                     | The "Add connection" button and the row actions (Reconnect, Disconnect, Configure webhook) are shown. |
| TC-3.3 | permission | local | Running stack; a member without `connection:create` (existing TC-3.x setup, kept; the read-only view is covered by mock TC-3.1) | 1. Sign in as that member. 2. Open Connections. | The list shows; no "Add connection" button and no row actions.                       |

#### BR-4: Pane beside the list

| Case   | Type     | Env  | Given                                                   | Steps                                                                                  | Expected                                                                                                                       |
| ------ | -------- | ---- | ------------------------------------------------------- | -------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------ |
| TC-4.1 | positive | mock | Admin; one connection; desktop width (at least 1024px)  | 1. Open Connections. 2. Press "Add connection".                                        | A pane titled "Add connection" opens beside the list, with a Close control; the list is still visible.                         |
| TC-4.2 | boundary | mock | Admin; one connection; viewport 1024px wide             | 1. Open Connections. 2. Press "Add connection".                                        | The pane opens beside the list, list still visible.                                                                             |
| TC-4.3 | boundary | mock | Admin; one connection; viewport 1023px wide             | 1. Open Connections. 2. Press "Add connection".                                        | The pane replaces the list: the pane with title "Add connection" is shown and the list rows are not visible.                    |
| TC-4.4 | boundary | mock | Admin; one connection; viewport 390px wide              | 1. Open Connections. 2. Press "Add connection".                                        | The pane is full width and replaces the list; the Close control is visible.                                                     |

#### BR-5: Plugin choices

| Case   | Type     | Env  | Given                                                                      | Steps                                         | Expected                                                                                                                                       |
| ------ | -------- | ---- | -------------------------------------------------------------------------- | --------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------- |
| TC-5.1 | positive | mock | Admin; the mock installs a GitHub-like, a Jira-like and a no-logo plugin   | 1. Open Connections. 2. Press "Add connection". | Under the legend "Connection" with the line "Pick what to connect to this project.", one choice per installed plugin (three), each with its logo (initials for the no-logo plugin), its name and the Repository and/or Board chips for what it is used for. |
| TC-5.2 | boundary | mock | Admin; exactly one plugin installed                                        | 1. Open the Add pane.                         | Exactly one choice is shown.                                                                                                                    |

#### BR-6: Method step, fields, help text, Back

| Case   | Type       | Env  | Given                                                              | Steps                                                                                                  | Expected                                                                                                                                                                         |
| ------ | ---------- | ---- | ------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| TC-6.1 | positive   | mock | Admin; a plugin with two or more methods                           | 1. Open the Add pane. 2. Pick that plugin.                                                             | The pane moves on at once, with no Continue on the plugin step, to the method choice with a Continue button and a Back control.                                                    |
| TC-6.2 | positive   | mock | Admin; a plugin with two or more methods                           | 1. Pick the plugin. 2. Choose a method. 3. Press Continue.                                              | That method's fields show with the help text the plugin has today (Jira and Trello texts as in their connect specs).                                                              |
| TC-6.3 | boundary   | mock | Admin; a plugin with exactly one method                            | 1. Open the Add pane. 2. Pick that plugin.                                                             | No method choice is shown; the fields show straight away, with the help text.                                                                                                      |
| TC-6.4 | navigation | mock | Admin; the fields step of a plugin is open from the Add pane       | 1. Press Back.                                                                                         | The plugin choices show again, with the title "Add connection".                                                                                                                    |
| TC-6.5 | navigation | mock | Admin; a plugin with two or more methods, on its method step      | 1. Press Back.                                                                                         | The plugin choices show again.                                                                                                                                                     |
| TC-6.6 | negative   | mock | Admin; a plugin whose connect form shows a field error today (see TC-7.1) | 1. Open its fields. 2. Save with the field empty.                                             | The field error text the plugin shows today appears on that field (same text as before the redesign).                                                                              |

#### BR-7: Field errors, values kept

| Case   | Type       | Env   | Given                                                                                 | Steps                                                                                                          | Expected                                                                                                                               |
| ------ | ---------- | ----- | ------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------- |
| TC-7.1 | negative   | mock  | Admin; a plugin with a text field and a secret field, both required                   | 1. Pick the plugin. 2. Type a value in the text field only. 3. Press the save control.                         | An error shows on the secret field; the pane stays open; the text field still holds the typed value; no new row appears in the list.   |
| TC-7.2 | negative   | mock  | Admin; the mock refuses a field value with a field-level error                        | 1. Fill both fields. 2. Press the save control.                                                                | The refusal shows under the refused field; the pane stays open; the other typed text is kept; the secret field is empty (cleared after the failed request). |
| TC-7.3 | positive   | mock  | Admin; as TC-7.1                                                                      | 1. Fill both fields with valid values. 2. Press the save control.                                              | No field error is shown (the valid class); the connect succeeds (see BR-8).                                                            |
| TC-7.4 | negative   | local | Running stack with the fake provider; admin                                           | 1. Open the Add pane. 2. Pick the fake plugin. 3. Save with a refused value (existing TC-2.3 data). 4. Observe. | The error shows on the field; the pane stays open with the other typed values; the connection is not in the list.                      |

#### BR-8: Form connect success

| Case   | Type     | Env   | Given                                                                  | Steps                                                                                         | Expected                                                                                                                       |
| ------ | -------- | ----- | ---------------------------------------------------------------------- | --------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------ |
| TC-8.1 | positive | mock  | Admin; a form-method plugin with a logo named "<name>"                 | 1. Open the Add pane. 2. Pick the plugin. 3. Fill valid fields. 4. Press the save control.   | The pane closes; the toast "Connected <name>." shows; a new row for the plugin appears in the list with its logo.              |
| TC-8.2 | state    | mock  | Admin; one connection to the plugin already exists                     | 1. Add a connection to the same plugin with valid fields.                                      | A second row for the same plugin appears (a second connection to a connected plugin is allowed), toast shown.                  |
| TC-8.3 | positive | local | Running stack with the fake provider; admin                            | 1. Open the Add pane, pick the fake plugin, fill valid fields, save (existing TC-2.2 flow).   | The pane closes; the toast "Connected <name>." shows; the new connection is in the list.                                       |

#### BR-9: Redirect return

| Case   | Type     | Env   | Given                                                                   | Steps                                                                                       | Expected                                                                                                                  |
| ------ | -------- | ----- | ----------------------------------------------------------------------- | ------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------- |
| TC-9.1 | positive | mock  | Admin; a redirect-method plugin named "<name>"                          | 1. Open Connections with `?connected=<connection id>` in the address (the return from the provider). | The banner "Connected <name>." shows; the list shows the connection; no pane is open.                                     |
| TC-9.2 | negative | mock  | Admin                                                                   | 1. Open Connections with `?connectError=<reason>` in the address.                            | The banner "<name> was not connected" shows; the list shows; no pane is open.                                             |
| TC-9.3 | state    | mock  | Admin; the Add pane open on a redirect plugin                           | 1. Press Continue. 2. The mock redirects back with `?connected=`.                           | The page lands on Connections with the "Connected <name>." banner and the pane closed.                                    |
| TC-9.4 | positive | local | Running stack with the fake provider (existing TC-2.1 flow); admin      | 1. Add a connection with a redirect method. 2. Complete the fake provider's install. 3. Return. | Back on Connections the "Connected <name>." banner shows, the list is refreshed with the new connection, the pane is closed. |

#### BR-10: Saving blocks closing

| Case    | Type     | Env  | Given                                                                    | Steps                                                                                   | Expected                                                                                     |
| ------- | -------- | ---- | ------------------------------------------------------------------------ | --------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------- |
| TC-10.1 | state    | mock | Admin; the mock holds the connect response open                          | 1. Fill valid fields. 2. Press the save control. 3. While held, inspect the fields.     | Every field is read only.                                                                    |
| TC-10.2 | negative | mock | As TC-10.1, request still held                                           | 1. Press Close.                                                                         | The pane stays open.                                                                          |
| TC-10.3 | negative | mock | As TC-10.1, request still held                                           | 1. Press Escape.                                                                        | The pane stays open.                                                                          |
| TC-10.4 | state    | mock | As TC-10.1                                                               | 1. Release the held response with success.                                              | The pane closes with the toast "Connected <name>."                                            |

#### BR-11: Close and Escape

| Case    | Type       | Env  | Given                                                          | Steps                                                                 | Expected                                                                                  |
| ------- | ---------- | ---- | -------------------------------------------------------------- | --------------------------------------------------------------------- | ----------------------------------------------------------------------------------------- |
| TC-11.1 | navigation | mock | Admin; one connection; the Add pane open with typed values     | 1. Press Close.                                                       | The pane closes; the list still shows the one row; no connection was added; focus returns to the "Add connection" button. |
| TC-11.2 | navigation | mock | As TC-11.1                                                     | 1. Press Escape.                                                      | The pane closes; the list is unchanged.                                                    |
| TC-11.3 | navigation | mock | Admin; the Add pane open on the plugin choices step            | 1. Press Close.                                                       | The pane closes and the address no longer carries `add`.                                   |
| TC-11.4 | navigation | mock | Admin; the Reconnect pane open on a row                        | 1. Press Close.                                                       | The pane closes; focus returns to that row's Reconnect button; the row's health is unchanged. |

#### BR-12: Reload keeps the step

| Case    | Type       | Env  | Given                                                              | Steps                                                                                 | Expected                                                                                                   |
| ------- | ---------- | ---- | ------------------------------------------------------------------ | ------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------- |
| TC-12.1 | persistence | mock | Admin                                                              | 1. Press "Add connection". 2. Reload the page.                                        | The pane is open on the plugin choices again.                                                              |
| TC-12.2 | persistence | mock | Admin; a known plugin                                              | 1. Pick the plugin, reaching its fields. 2. Reload.                                   | The pane is open on that plugin's step again (fields, or its method choice when it has two or more methods), with empty fields (typed values and secrets are not kept). |
| TC-12.3 | persistence | mock | Admin; a known plugin id                                           | 1. Open the address with `?add=<that plugin's id>` directly.                          | The pane opens on that plugin's step.                                                                      |
| TC-12.4 | negative   | mock | Admin                                                              | 1. Open the address with `?add=<an id of no installed plugin>`.                       | The plain list shows with no pane; no connect request is made.                                             |
| TC-12.5 | navigation | mock | Admin; the pane opened from the list                               | 1. Press the browser Back.                                                            | The pane closes and the list shows.                                                                        |
| TC-12.6 | navigation | mock | Admin; a plugin's fields step opened through the picker           | 1. Press the browser Back.                                                            | The pane closes (the browser Back closes it; it does not step to the plugin choices).                       |

#### BR-13: Reconnect opens at the fields

| Case    | Type     | Env  | Given                                                                  | Steps                                         | Expected                                                                                                              |
| ------- | -------- | ---- | ---------------------------------------------------------------------- | --------------------------------------------- | --------------------------------------------------------------------------------------------------------------------- |
| TC-13.1 | positive | mock | Admin; a connection needing reconnect with a form method               | 1. Press Reconnect on its row button.         | The pane opens headed "Reconnect" with that plugin's logo and name, on the saved method's fields; no plugin choices; no method choice; Cancel shown (not Back). |
| TC-13.2 | positive | mock | As TC-13.1                                                             | 1. Open the row menu. 2. Choose Reconnect.    | The same pane as TC-13.1.                                                                                             |
| TC-13.3 | state    | mock | The Reconnect pane open; admin                                         | 1. Press "Add connection".                    | The pane switches to Add on the plugin choices, with empty fields.                                                    |
| TC-13.4 | negative | mock | A connection whose plugin is no longer installed                       | 1. Open Connections.                          | The row offers no Reconnect (as today).                                                                               |
| TC-13.5 | negative | mock | Admin                                                                  | 1. Open the address with `?reconnect=<id of no connection>`. | The plain list shows with no pane.                                                                      |

#### BR-14: Reconnect success

| Case    | Type     | Env   | Given                                                                                             | Steps                                                                          | Expected                                                                                                          |
| ------- | -------- | ----- | ------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------- |
| TC-14.1 | positive | mock  | Admin; a row with health "needs reconnect"                                                        | 1. Press Reconnect. 2. Fill valid fields. 3. Press the save control.            | The pane closes; the toast "Connected <name>." shows; the row's health reads Working.                              |
| TC-14.2 | state    | mock  | Admin; a connection with a managed webhook (existing `managed-webhook.spec.ts` setup)            | 1. Press Reconnect. 2. Read the pane. 3. Save valid fields.                     | The pane shows the reconnect note for a managed webhook; after saving changed credentials, the toast shows, health reads Working, the Trello webhook is removed (not Active) and the board mode is Polling; the webhook secret is kept. |
| TC-14.3 | state    | local | Running stack; a connection with health needs reconnect (existing `connection-health.spec.ts`)    | 1. Reconnect it with valid credentials.                                         | The row's health returns to Working.                                                                                |

#### BR-15: Whole-form failure

| Case    | Type     | Env   | Given                                                              | Steps                                                                   | Expected                                                                                                   |
| ------- | -------- | ----- | ------------------------------------------------------------------ | ----------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------- |
| TC-15.1 | negative | mock  | Admin; the mock answers the connect call with a provider refusal   | 1. Fill valid fields. 2. Press the save control.                        | A whole-form message with the Request ID shows in the pane; the pane stays open.                           |
| TC-15.2 | negative | mock  | Admin; the mock answers "provider unreachable" (`connections-unavailable.spec.ts`) | 1. Fill valid fields. 2. Press the save control.        | The unreachable message shows in the pane; the pane stays open.                                            |
| TC-15.3 | negative | mock  | Admin; the mock answers an unexpected error                        | 1. Fill valid fields. 2. Press the save control.                        | A whole-form message shows; the pane stays open; the secret field is empty.                                |
| TC-15.4 | negative | local | Running stack with the fake provider refusing (existing TC-2.4)   | 1. Connect with the refusing setup.                                     | The whole-form message shows in the pane; the pane stays open.                                             |

#### BR-16: Load error and loading

| Case    | Type     | Env  | Given                                                               | Steps                                                  | Expected                                                                              |
| ------- | -------- | ---- | ------------------------------------------------------------------- | ------------------------------------------------------ | ------------------------------------------------------------------------------------- |
| TC-16.1 | state    | mock | Admin; the mock holds the connections response                      | 1. Open Connections.                                   | Skeleton rows show; no "Add connection" button.                                       |
| TC-16.2 | negative | mock | Admin; the connections request fails                                | 1. Open Connections.                                   | The load error with Retry shows; no "Add connection" button.                          |
| TC-16.3 | negative | mock | Admin; the plugins request fails                                    | 1. Open Connections.                                   | The load error with Retry shows; no "Add connection" button.                          |
| TC-16.4 | state    | mock | As TC-16.2, then the mock succeeds                                  | 1. Press Retry.                                        | The list shows and the "Add connection" button appears.                               |

#### BR-17: No plugins installed

| Case    | Type     | Env  | Given                                      | Steps                           | Expected                                                      |
| ------- | -------- | ---- | ------------------------------------------ | ------------------------------- | ------------------------------------------------------------- |
| TC-17.1 | boundary | mock | Admin; the plugins list is empty           | 1. Press "Add connection".      | The pane says no plugins are available to connect; no plugin choice is shown. |
| TC-17.2 | positive | mock | Admin; one plugin installed                | 1. Press "Add connection".      | The no-plugins message is not shown; the choice is.           |

#### BR-18: Initials fallback

| Case    | Type     | Env  | Given                                                                           | Steps                                | Expected                                                                   |
| ------- | -------- | ---- | ------------------------------------------------------------------------------- | ------------------------------------ | -------------------------------------------------------------------------- |
| TC-18.1 | positive | mock | A connection to the no-logo plugin                                              | 1. Open Connections.                 | The row shows the plugin's initials in the same tile where a logo would be. |
| TC-18.2 | positive | mock | The no-logo plugin installed; admin                                             | 1. Open the Add pane.                | Its choice shows initials in the same tile.                                  |
| TC-18.3 | boundary | mock | A connection whose plugin is no longer installed                                | 1. Open Connections.                 | The row shows initials in the same tile, with the row otherwise intact.     |

#### BR-19: Viewer with ?add=

| Case    | Type       | Env   | Given                                                                  | Steps                                                       | Expected                                                                                   |
| ------- | ---------- | ----- | ---------------------------------------------------------------------- | ----------------------------------------------------------- | ------------------------------------------------------------------------------------------ |
| TC-19.1 | permission | mock  | Member with `connection:read` only                                     | 1. Open the address with `?add=new`.                        | The list shows; no pane; no "Add connection" button.                                       |
| TC-19.2 | permission | mock  | Same member                                                            | 1. Open the address with `?add=<a known plugin id>`.        | The list shows; no pane.                                                                    |
| TC-19.3 | permission | mock  | Same member                                                            | 1. Open the address with `?reconnect=<a connection id>`.    | The list shows; no pane.                                                                    |
| TC-19.4 | permission | local | Running stack; a member without `connection:create` (existing TC-3.x) | 1. Send the connect request as that member (POST for the project's connections).            | The response is 403.                                      |
| TC-19.5 | permission | local | Running stack; an admin of project P1 in org A (existing TC-3.x)       | 1. Send the connect request for a project of org B, then for project P2 where the admin has no grant. | Each response is 404.                               |

#### BR-20: Other row actions unchanged

| Case    | Type       | Env  | Given                                             | Steps                                      | Expected                                                                  |
| ------- | ---------- | ---- | ------------------------------------------------- | ------------------------------------------ | ------------------------------------------------------------------------- |
| TC-20.1 | state      | mock | Admin; a connection                               | 1. Open the row menu. 2. Choose Disconnect. | The same Disconnect confirmation dialog as before the redesign; confirming removes the row. |
| TC-20.2 | state      | mock | Admin; a connection with a managed webhook        | 1. Open the row menu. 2. Choose Configure webhook. | The same Configure webhook dialog as before.                           |
| TC-20.3 | navigation | mock | Member with `connection-user-mapping:read`        | 1. Open the row menu. 2. Choose Provider users. | The same Provider users page as before.                              |

#### BR-21: Pane header

| Case    | Type       | Env  | Given                                                                  | Steps                                                         | Expected                                                                                                                                 |
| ------- | ---------- | ---- | ---------------------------------------------------------------------- | ------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------- |
| TC-21.1 | state      | mock | Admin                                                                  | 1. Open the Add pane.                                         | The title is the plain "Add connection", with no logo.                                                                                   |
| TC-21.2 | positive   | mock | Admin; a plugin with logo and two or more methods                      | 1. Pick the plugin. 2. Read the header on the method step. 3. Choose a method, Continue, read the header on the fields. | The header reads "Add connection · <logo> <name>" with the plugin's logo and its display name on both steps, unchanged between them; the accessible name is "Add connection <name>". |
| TC-21.3 | boundary   | mock | Admin; the no-logo plugin                                              | 1. Pick the plugin.                                           | The header shows the plugin's initials in place of the logo, and the display name.                                                       |
| TC-21.4 | positive   | mock | Admin; a row for a plugin with a logo                                  | 1. Press Reconnect on the row.                                | The header reads "Reconnect <logo> <name>"; the accessible name is "Reconnect <name>".                                                    |
| TC-21.5 | state      | mock | Admin; a plugin picked; the mock refuses the save                      | 1. Fill fields. 2. Save (error shows). 3. Read the header.   | The header still reads "Add connection · <logo> <name>" while saving and with the error shown.                                          |
| TC-21.6 | boundary   | mock | Admin; a plugin with a long display name                               | 1. Pick the plugin.                                           | The long name wraps within the header and does not overflow the pane.                                                                    |

#### BR-22: Add on the description row

| Case    | Type       | Env  | Given                                                              | Steps                                    | Expected                                                                                                                              |
| ------- | ---------- | ---- | ------------------------------------------------------------------ | ---------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------- |
| TC-22.1 | positive   | mock | Admin; the list ready                                              | 1. Open Connections.                     | The page header holds the title "Connections" only; the row under it has the description "Plugins this project is connected to. Pick the repository and board from them on Repository and board." on the left and "Add connection" on the right. |
| TC-22.2 | state      | mock | Admin; the mock holds the connections response                     | 1. Open Connections.                     | While loading, no "Add connection" button is shown.                                                                                   |
| TC-22.3 | negative   | mock | Admin; the connections request fails                               | 1. Open Connections.                     | On the load error, no "Add connection" button is shown.                                                                               |
| TC-22.4 | permission | mock | Read-only member; the list ready                                   | 1. Open Connections.                     | The description row shows; no "Add connection" button.                                                                                |
| TC-22.5 | boundary   | mock | Admin; phone width 390px                                           | 1. Open Connections.                     | The first sentence of the description and the "Add connection" button are shown; the second sentence is hidden.                       |

### Open questions

- Q1 (BR-4, TC-4.1, TC-5.1): the spec names the plugin choices step title "Add connection" (BR-4, BR-21) but the User flows text says the pane opens on "Choose a connection". Until answered, the cases assert the title "Add connection" and the legend "Connection".
- Q2 (BR-7, BR-8, BR-10, BR-14, BR-15): no source states the label of the save control. Until answered, the cases say "the save control".
- Q3 (BR-7, TC-7.2): no source states the field error texts or which value the mock refuses. Until answered, the cases assert an error appears on the refused field.
- Q4 (BR-15, TC-15.1 to TC-15.3): no source states the whole-form message texts. Until answered, the cases assert a message and the Request ID are shown.
- Q5 (BR-12, TC-12.6): "the browser Back closes it" is stated, but not whether Back from a deeper step first returns to the plugin choices. Until answered, TC-12.6 asserts it closes the pane.
- Q6 (BR-19, TC-19.4, TC-19.5): the connect route is not named in the sources read. Until answered, the cases say "the connect request" and assert only 403 and 404.
- Q7 (BR-20, TC-20.1 to TC-20.3): "the same dialogs and pages as today" has no stated text. Until answered, the cases assert the dialog or page opens and match today's behaviour in the existing specs.
- Q8 (BR-22, TC-22.5): the 390px width is taken from the spec's phone width in the BR-4 testing row; the exact phone breakpoint for hiding the second sentence is not stated.
