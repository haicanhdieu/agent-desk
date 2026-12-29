<!-- dev-plan: kind=spec id=plugin-user-guides rev=2 hash=4a5bbb4fc0bd source=issue#751 -->
# Plugin user guides design

Status: draft. Sensitive paths: connections/auth (building the connect callback URL).
Source: issue #751

## Summary

People cannot set up a provider from what Agent Desk tells them: what to create there, which values to set and which to bring back.
Each choice on a form (connect method or agent credential type) gets its own user guide, stored with its plugin, that opens in a dialog from that form, with this deployment's address filled in.
The GitHub App fields also show the connections callback URL with Copy.

## Business rules

Confirmed by the human at planning time.

### Goal

From the form, people open a guide with the values to set at the provider and the values to bring back.

In scope:

- 18 guides, one per connect method, login method and agent credential choice: 6 connection, 5 login method and 7 agent guides (see Choices and their guides).
- An index of the guides.
- For every value a person pastes or uploads, how to get it: the exact command or page (BR-47 to BR-64).
- A guide link and dialog on each related form.
- The GitHub callback URL with Copy.
- The GitHub runbook table lists the connections callback URL.
- The GitHub App form note names Members: read, and its webhook sentence is reworded (BR-22).
- The GitLab form says group access tokens cannot be used for runs.

Existing field help, notes and "Before you start" steps stay; only what is wrong changes. Guides are text only, with no screenshots.

The provider steps are checked against the providers' latest official docs, not against their live screens. This replaces the issue's criterion "Every provider step is checked against the live provider". "Links to official docs, with the date checked" and "Plan and version claims are checked against official docs" stand.

### Actors

| Actor | May do |
| ----- | ------ |
| Project Owner or Admin (`connection:create`) | Connects and reconnects providers, and reads the connection guides on those forms |
| Project Owner or Admin (`agent:update`, `secret:update`) | Sets agent credentials, and reads the agent guides on those forms |
| Platform admin (`platform-setting:update`) | Adds and edits login methods, and reads the login guides |
| First-run setup person (holds the setup code) | Fills the first login method form, and reads its guide |
| Anyone who sees a form, whatever the role | Reads that form's guide. This includes the read-only agent view, which needs `agent:read` only. No new permission. The built-in Member and Viewer roles no longer hold `agent:read`, so by default they see no agent form and no guide |
| Provider admin (outside Agent Desk, for example an org owner or a Jira admin) | Nothing in Agent Desk; named in guide text only |

### Rules

Surface: UI (the change is seen on the web forms).

| Id    | Category   | Rule                                                                                                                                                                                                                    |
| ----- | ---------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| BR-1  | happy path | When a project admin picks GitHub, GitLab, Jira or Trello in Add connection, the pane (method choice and fields) shows "Not sure what to set up at {name}?" with "Read the setup guide", for the method selected. |
| BR-2  | happy path | When the admin reconnects one of those connections, the pane shows the same line and button, for the saved method. |
| BR-3  | happy path | When the admin presses "Read the setup guide", a dialog shows the guide of the selected choice, formatted, and names that choice when the plugin has two or more. |
| BR-4  | state      | When the guide is closed (Close or Escape), the form is still open with typed values (secrets included) intact.                                                                                                          |
| BR-5  | happy path | When the admin is on the GitHub App fields (add or reconnect), the pane shows `<public address>/api/connections/github/callback` with Copy, whether or not Client ID is filled; Copy puts that exact text on the clipboard. The token method does not show it. |
| BR-6  | data       | When a guide is shown, `<PUBLIC_ORIGIN>` reads as this deployment's public address with no trailing slash.                                                                                                               |
| BR-7  | happy path | When a platform admin adds or edits a GitHub, GitLab, Google, Keycloak or OpenID Connect login method, the form offers that method's guide.                                                                              |
| BR-8  | data       | When the login guide is opened, its redirect URL is the one the form beside it shows (typed slug; empty slug: the method id; editing: the saved URL).                                                                     |
| BR-9  | permission | When the first-run setup person fills the login method form, the same guide button and dialog work.                                                                                                                       |
| BR-10 | happy path | When an agent is picked on the Agent pane (add, edit, view) or the project setup agent step, the guide button opens the guide of the chosen agent and the selected credential choice (the saved choice for a saved credential). |
| BR-11 | edge       | When a plugin or a choice has no guide, no line and no button are shown. |
| BR-12 | security   | When values or secrets are typed in the form, the guide never shows them.                                                                                                                                                 |
| BR-13 | content    | When a guide is opened, it shows each applicable item of "Every guide must have" (listed in issue #751) for its own choice, including whose name appears and one line on when the other choice fits, and the plugin's "Must explain" points; field names, permissions and URLs match the form. |
| BR-14 | content    | When a guide is opened, it has no operator, `.env` or code details; a runbook is linked where needed.                                                                                                                     |
| BR-15 | happy path | When the admin follows a link in a guide, it opens in a new tab.                                                                                                                                                          |
| BR-16 | error      | When the admin is on the GitLab Bot account field, the help says a group access token connects but runs cannot use it.                                                                                                    |
| BR-18 | error      | When the guide view cannot be loaded, the dialog says so with Try again; the form is untouched.                                                                                                                           |
| BR-19 | content    | When the admin is on the GitHub App fields, the note also lists organization permission Members: read.                                                                                                                    |
| BR-20 | content    | When a guide is opened, its provider steps and field names match the provider's latest official docs, and it links to those docs with the date checked.                                                                    |
| BR-21 | permission | When a person can see a form but not change it (read-only agent view: `agent:read` without `agent:update`), the guide button is enabled and opens the guide. |
| BR-22 | content | When the admin is on the GitHub App fields, the note's webhook sentence reads "For webhooks, connect first, then use Configure webhook and subscribe to Issue comments." instead of asking to subscribe at App creation. |
| BR-23 | content | GitHub App guide: for organization repositories, create the App under the organization or allow installation on any account. |
| BR-24 | content | GitHub App guide: the value table gives Homepage URL = public address. |
| BR-25 | content | GitHub App guide: Setup URL is optional, the same URL as the connections Callback URL; without it Agent Desk finds the installation itself. |
| BR-26 | content | GitLab bot account guide: states the gitlab.com plan needed for service account, project and group tokens. GitLab personal access token guide: states the plan for personal tokens. |
| BR-27 | content | Both GitLab guides: webhook needs GitLab 19.1 or later; generate a signing token (`whsec_...`), tick Comments and Confidential comments, turn on SSL verification; older GitLab uses polling. |
| BR-28 | content | Both GitLab guides: warn that a reply to a command in an internal note is visible to everyone who can see the issue. |
| BR-29 | content | Both GitLab guides: a self-hosted address must be `https://` and publicly reachable; no operator setting named (BR-14), runbook linked. |
| BR-30 | content | Both GitLab guides: common errors with fixes for missing scope, expired token, wrong token type for the method. |
| BR-31 | content | Jira guide: says Jira is a board only and Atlassian Cloud only. |
| BR-32 | content | Jira guide: errors with fixes for email or token refused (Jira does not say which), account locked by a CAPTCHA, site address with a path. |
| BR-33 | content | Trello guide: says Trello is a board only. |
| BR-34 | content | Trello guide: create an app ("doesn't use Power-up capabilities"), generate an API key, add the public address to Allowed origins. |
| BR-35 | content | Trello guide: errors with fixes for secret pasted as the token, board closed or not shared with the account, webhook address not reachable. |
| BR-36 | content | GitHub sign-in guide: create an OAuth App, not the project's GitHub App. |
| BR-37 | content | Each of the five sign-in guides: people also need a verified email at the provider and an invitation. |
| BR-38 | content | Both Claude Code guides: the API address is optional and must be public `https`. |
| BR-39 | content | Codex sign-in file guide: a file without a refresh token is saved but its runs fail at start. Both Codex guides: names which models need an API key. |
| BR-40 | content | OpenCode credentials file guide: the file takes a ChatGPT sign-in or API keys for OpenAI, Anthropic and OpenRouter. OpenCode endpoint guide: the endpoint must be OpenAI-compatible chat completions on public `https`. |
| BR-41 | content | Each of the six agent credential guides: the credential is secret and never shown again after saving. (The OpenCode no sign-in guide has no credential.) |
| BR-42 | content | Each of the seven agent guides: says how that choice is billed (the OpenCode no sign-in guide: free models, no credential). |
| BR-43 | happy path | When a connector has two methods (GitHub, GitLab), changing the selected method radio changes which guide the button opens. |
| BR-44 | happy path | When the credential choice on an agent form is changed (on add, or while replacing), the guide changes; changing back restores it. |
| BR-45 | edge | When OpenCode has no credential choice selected, the button opens the no sign-in guide (use without signing in; it says to select a choice to see its guide). |
| BR-46 | content | When a choice's guide is opened, it has only that choice's steps, fields, permissions and errors, and none of the other choice's setup (for example, the token guide has no App creation steps). |
| BR-47 | content | Every guide with a value to paste or upload: per value, the exact command or page, what to copy, whether it is shown once, and what to do if it is not there. |
| BR-48 | content | A3: install `npm install -g @openai/codex`; sign in into a folder only for Agent Desk with file storage: `mkdir -p ~/.codex-agentdesk && CODEX_HOME=~/.codex-agentdesk codex -c 'cli_auth_credentials_store="file"' login` (PowerShell equivalent for Windows); `--device-auth` on a machine with no browser (turn on device code login in ChatGPT settings first). |
| BR-49 | content | A3: the file to paste is `~/.codex-agentdesk/auth.json` (Windows `%USERPROFILE%\.codex-agentdesk\auth.json`), with a command per OS to show it; do not paste the one in `.codex`. |
| BR-50 | content | A3: file missing: rerun the BR-48 command and check with `CODEX_HOME=~/.codex-agentdesk codex login status` (PowerShell form too). No config.toml edit, no plain `codex logout`. |
| BR-51 | content | A3: paste the whole file; it must be a ChatGPT sign-in (tokens with refresh_token); a file from API-key sign-in does not work: use the API key choice. |
| BR-52 | content | A3, A5: do not use or copy that same ChatGPT sign-in anywhere else; its token changes on refresh and one copy stops working. |
| BR-53 | content | A5: install OpenCode v2: `curl -fsSL https://opencode.ai/v2/install \| bash`, or `npm install -g @opencode/cli`; Windows: the zip download; the old `opencode-ai` package cannot export. |
| BR-54 | content | A5: every command uses `XDG_DATA_HOME=~/.opencode-agentdesk` and `--standalone` (PowerShell: `$env:XDG_DATA_HOME`): `... opencode auth login --standalone openai` choosing "Codex browser (legacy)" or "Codex device code (legacy)" (not "Sign in with ChatGPT"); keys: `... opencode auth login --standalone <openai\|anthropic\|openrouter> --method key`. |
| BR-55 | content | A5: `XDG_DATA_HOME=~/.opencode-agentdesk opencode auth export --standalone openai > credentials.json` (or anthropic, openrouter); without a provider name for several (the folder holds only the logins made for Agent Desk); one active login per provider; paste the whole file (starts with `[`), then delete it. |
| BR-56 | content | A5: export fails: unknown command = old version; `[]` = not signed in in that folder, check `XDG_DATA_HOME=~/.opencode-agentdesk opencode auth list --standalone` and that every command had the folder; there is no auth.json to copy. |
| BR-57 | content | A1: `claude setup-token`, approve in the browser, copy the printed token (shown once, not saved, one year, Pro/Max/Ultra/Team/Enterprise); what to do if the command is missing (install or update Claude Code). |
| BR-58 | content | A2, A4, A5, A6: where each API key is created: Anthropic Console API keys, platform.openai.com/api-keys, OpenRouter keys page, and for A6 the endpoint's operator, plus where the endpoint address and model id come from. |
| BR-59 | content | G1, G2: the GitHub page for each of App ID, slug, private key, Client ID, client secret; and for the token. |
| BR-60 | content | G3, G4: the GitLab page for each token type and for the webhook signing token. |
| BR-61 | content | G5: site address from the browser bar, account email, API token page at id.atlassian.com. |
| BR-62 | content | G6: Trello app page for API key and secret; "Create token on Trello" for the token. |
| BR-63 | content | L1-L5: the provider console path for each field (GitHub OAuth App; GitLab application and address; Google OAuth client; Keycloak address, realm, client ID, Credentials tab secret; OIDC issuer from the provider's discovery address, client ID, secret). |
| BR-64 | content | Connector guides: where the webhook secret comes from (Generate in Configure webhook; GitLab: generated in GitLab). |

BR-17 is dropped; its id is not reused. In the table, `\|` stands for a plain pipe. The guide codes in BR-47 to BR-64 are: G1 and G2 GitHub App and token, G3 and G4 GitLab bot account and personal token, G5 Jira, G6 Trello, L1 to L5 the sign-in guides, A1 and A2 Claude Code subscription and API key, A3 and A4 Codex sign-in file and API key, A5, A6 and A7 OpenCode credentials file, endpoint and no sign-in. A7 has nothing to paste.

### Choices and their guides

| Plugin | Choice (code id) | Guide file |
| ------ | ---------------- | ---------- |
| GitHub | GitHub App (`app`) | `connect-github-app.md` |
| GitHub | Personal access token (`token`; fine-grained and classic are one method) | `connect-github-token.md` |
| GitLab | Bot account (`bot`; service account, project or group token in one field) | `connect-gitlab-bot.md` |
| GitLab | Personal access token (`pat`) | `connect-gitlab-token.md` |
| Jira | API token (`token`), the only one | `connect-jira.md` |
| Trello | API key and token (`key`), the only one | `connect-trello.md` |
| GitHub, GitLab, Google, Keycloak, OpenID Connect sign-in | one method each, no choice (optional fields are not choices) | `sign-in-github.md`, `sign-in-gitlab.md`, `sign-in-google.md`, `sign-in-keycloak.md`, `sign-in-oidc.md` |
| Claude Code | Subscription token (`oauth_token`) | `connect-claude-code-subscription.md` |
| Claude Code | API key (`api_key`) | `connect-claude-code-api-key.md` |
| OpenAI Codex | Sign-in file (`auth_json`) | `connect-codex-sign-in-file.md` |
| OpenAI Codex | API key (`api_key`) | `connect-codex-api-key.md` |
| OpenCode | Credentials file (`auth_json`) | `connect-opencode-credentials-file.md` |
| OpenCode | API endpoint and key (`api_key`) | `connect-opencode-api-key.md` |
| OpenCode | Nothing selected (the credential is optional; free models) | `connect-opencode-free.md` |

What each guide holds of the issue's other points:

- GitHub App: the App value table, install and owner approval, Client ID and secret optional (leaving them empty is simplest), the App and sign-in URLs differ, and the errors (`redirect_uri`, slug mismatch, wrong key file, approval pending, repository missing).
- GitHub token: fine-grained permissions and classic `repo`, organization approval, fine-grained limits, runs act as a person, the webhook is added in the repository's settings (needs repository admin), and errors for token permissions, approval and repository missing. No App steps.
- GitLab bot account: token types and who can create each (Maintainer or Owner for a project token), Developer role, group tokens are refused by runs. GitLab personal token: your own token, acts as you.
- GitHub sign-in: says the sign-in URL differs from the connections callback.
- Agent guides of one plugin: each says only how to create its own credential.

### Not observable

- The index file `docs/user-guides/README.md` and the GitHub runbook callback row: repository docs, not app UI.
- The index links all 18 guides.
- "A new user can connect each provider with only its guide": a content review outcome, covered by BR-13, BR-20, BR-23 to BR-35 and BR-46.
- No new permission, no stored data and no events: nothing to see.

### States

No state change. Reading a guide never changes connection, login method or credential state.

### Limits and validation

No new input. Placeholders are filled from app data only. URLs use the public origin with no trailing slash. A guide is at most 40,000 characters.

### Edge cases

- The dialog is opened with typed values or secrets in the form: the values are kept, and Escape closes the dialog only.
- A plugin or a choice has no guide (the fake plugins): no line and no button, never another choice's guide.
- OpenCode with nothing selected: the no sign-in guide. Once a credential type is picked, the form cannot go back to nothing selected except by changing the provider.
- The login slug is empty: the guide shows the same redirect URL as the form (the method id; on edit, the saved URL).
- The guide view cannot be loaded: the dialog says so and the form stays usable.
- A value is unknown before connecting (the webhook URL): the guide says to take it from Configure webhook.

### Tenancy and permission

Guides are static product text and hold no tenant data; they show only the deployment's public origin and the slug on screen. Typed field values and secrets never appear in a guide. No new permission: the guide link shows to whoever sees the form.

| Screen | Permission of the form | Level | Tenant data touched by the guide |
| ------ | ---------------------- | ----- | -------------------------------- |
| Connect pane (add, reconnect) | `connection:create` | project | none |
| Agent pane (add, edit, view) and project setup agent step | `agent:read` to view; `agent:update`, `secret:update` to change | project | none |
| Platform login method dialog | `platform-setting:update` | platform | none |
| First-run setup form | public, needs the setup code | none | none |

### Lifecycle, compatibility and side effects

Nothing is stored: guides ship with the app. No comments, events or notifications. Existing connections, login methods and credentials are unchanged. The current runbooks stay for operators. The Sources page "Setup guide" link and the manifest `docsUrl` stay unchanged, because the link is outside the connect panes and a raw Markdown file would show `<PUBLIC_ORIGIN>`. The login `guidance.docsUrl` stays: it is the provider's official docs.

### Out of scope

- The fake plugins.
- Operator, `.env` and code details in user guides.

## Architecture

Confirmed by the human at planning time.

### Overview

```mermaid
flowchart LR
    subgraph plugins
        G["guide files and manifest (plugins/*)"]
    end
    subgraph packages
        SDK["manifest schemas (plugin-sdk)"]
        CORE["origin fill and callback URL helper (core)"]
        CON["DTO fields (contracts)"]
    end
    subgraph apps
        API["catalog responses (api)"]
        WEB["forms and GuideDialog (web)"]
        WRK["loads plugins (worker)"]
    end
    G -->|"guide text, callback"| API
    SDK -->|"validates"| G
    CORE -->|"filled text and URL"| API
    CON -->|"types"| API
    API -->|"guide on existing DTOs"| WEB
    G -->|"read at boot"| WRK
    classDef new fill:#dff0d8,stroke:#3c763d
    classDef changed fill:#fcf8e3,stroke:#8a6d3b
    class G new
    class SDK,CORE,CON,API,WEB changed
```

Guide text is plugin manifest data carried on the existing catalog DTOs, and the web renders it as-is. Generic code holds no provider names.

- **Plugins:** each plugin has one guide per choice in `docs/user-guides/`, named by topic and provider so that later guides can sit beside it: `connect-<name>.md` for connections and agents, `sign-in-<name>.md` for login methods. Each file is self-contained, with no include or shared-section mechanism, so shared items such as user mapping repeat. The manifest reads each file with `readFileSync(new URL('../docs/user-guides/<file>.md', import.meta.url))`. There is one guide per choice, not a list of guides; later guides add files beside these. Apps run TypeScript source, the API and worker images copy `plugins/` whole, and the root-only `docs` entry in `.dockerignore` does not exclude these folders. The fake plugins get no guide.
- **`packages/plugin-sdk`:** optional `connect[].guide` (both method kinds; the provider manifest has no root `guide`), `capabilities.credentialTypes[].guide`, `capabilities.noCredentialGuide` (for no credential type chosen, only meaningful when `credentialOptional`) and a root `guide` on the login manifest; optional `callback {label, help}` on the redirect connect method.
- **`packages/core`:** fills `<PUBLIC_ORIGIN>`, per connect method in `toProviderDto` (today methods are spread unchanged). One helper builds the connect callback URL and is used by both `toProviderDto` and `ConnectionsService.redirectUri`.
- **`apps/api`:** fills the guides per credential type in the plugins service and copies the fields into `AgentPluginDto` and `LoginPluginDto`.
- **`apps/web`:** a `GuideDialog` component (Streamdown, ADR-0101), opened from `ConnectPane`, `LoginMethodDialog`, `AgentPane` and the project setup agent step (`Setup2`). The web picks the guide from the current selection: the checked method radio (choose step), the method of the fields step or Reconnect, `authType` in `AgentPane` (the segmented control and the replace selector) and `type` in `Setup2`. Nothing chosen means `noCredentialGuide`; edit and view of a saved agent use the saved type's guide. `AgentKindView` names both new fields (Zod objects strip unknown keys); `agentKindViewsOf` spreads capabilities, so its mapping is unchanged, and `kindViewsOf` in the setup route uses it.

Placeholders:

- The server replaces `<PUBLIC_ORIGIN>` with `PUBLIC_ORIGIN`, trailing slashes stripped (not `window.location`). The shared callback helper strips them too, so the pane, the guide and `redirectUri` are identical.
- The web replaces only `<slug>`, in a login guide, with the form's current slug, because the server cannot know it before save.

Rules for guide authors: write placeholders inside backticks (a bare `<...>` is dropped by the renderer); links are absolute `https` (a relative link is dead inside the dialog); no images.

### Data model

No schema change.

### API

No new route. Optional fields are added to the responses of five existing routes. Authorization is unchanged.

| Method | Path | Who may call it | Request | Response | Contract |
| ------ | ---- | --------------- | ------- | -------- | -------- |
| GET | `/api/providers` | any signed-in user (no tenant data) | unchanged | `ProviderDto[]` with `guide` on each connect method, redirect method `callback` | `routes.providers.list` |
| GET | `/api/orgs/:orgId/available-plugins` | `project:create`, org | unchanged | `AvailablePluginsDto`: per-method `guide` and `callback` on connectors; per-credential-type `guide` and `noCredentialGuide` on agents | `routes.orgPlugins.available` |
| GET | `/api/projects/:projectId/available-plugins` | `project:read`, project | unchanged | as above | `routes.projectPlugins.list` |
| GET | `/api/platform/login-plugins` | `platform-setting:read`, platform | unchanged | `LoginPluginDto[]` with `guide` | `routes.platformLoginPlugins.list` |
| GET | `/api/login-setup/login-plugins` | public, needs the setup code | unchanged | `LoginPluginDto[]` with `guide` | `routes.loginSetup.plugins` |

Contract changes, all additive: `guide` is an optional string on each `ConnectMethodDto` (both kinds), on each credential type of `AgentPluginDto` and on `LoginPluginDto`; `AgentPluginDto` also gets an optional `noCredentialGuide`; the redirect `ConnectMethodDto` gets an optional `callback {label, value, help}`. `ProviderDto` has no root `guide`. `CONTRACT_VERSION` goes from 2.20.0 to 2.21.0.

No webhook or WebSocket change.

Naming: the existing paths are kept as they are.

### Folder structure

```text
plugins/
├── claude-agent/
│   ├── docs/user-guides/connect-claude-code-subscription.md  # A  Claude Code subscription token guide
│   ├── docs/user-guides/connect-claude-code-api-key.md       # A  Claude Code API key guide
│   ├── src/manifest.ts                                       # M  reads a guide per credential type
│   └── test/contract.test.ts                                 # M  guide loads; URLs and fields match
├── codex-agent/
│   ├── docs/user-guides/connect-codex-sign-in-file.md        # A  Codex sign-in file guide
│   ├── docs/user-guides/connect-codex-api-key.md             # A  Codex API key guide
│   ├── src/manifest.ts                                       # M  reads a guide per credential type
│   └── test/contract.test.ts                                 # M  guide loads; URLs and fields match
├── opencode-agent/
│   ├── docs/user-guides/connect-opencode-credentials-file.md # A  OpenCode credentials file guide
│   ├── docs/user-guides/connect-opencode-api-key.md          # A  OpenCode endpoint and key guide
│   ├── docs/user-guides/connect-opencode-free.md             # A  OpenCode no sign-in guide
│   ├── src/manifest.ts                                       # M  reads a guide per credential type
│   └── test/contract.test.ts                                 # M  guide loads; URLs and fields match
├── github-scm/
│   ├── docs/user-guides/connect-github-app.md                # A  GitHub App guide
│   ├── docs/user-guides/connect-github-token.md              # A  GitHub token guide
│   ├── src/manifest.ts                                       # M  guide per method, callback, Members: read note, webhook sentence, contract version
│   └── test/contract.test.ts                                 # M  guide loads; URLs and fields match
├── gitlab-scm/
│   ├── docs/user-guides/connect-gitlab-bot.md                # A  GitLab bot account guide
│   ├── docs/user-guides/connect-gitlab-token.md              # A  GitLab personal token guide
│   ├── src/manifest.ts                                       # M  guide per method, group token help, contract version
│   └── test/contract.test.ts                                 # M  guide loads; URLs and fields match
├── jira-tracker/
│   ├── docs/user-guides/connect-jira.md                      # A  Jira guide
│   ├── src/manifest.ts                                       # M  guide, contract version
│   └── test/contract.test.ts                                 # M  guide loads; URLs and fields match
├── trello-tracker/
│   ├── docs/user-guides/connect-trello.md                    # A  Trello guide
│   ├── src/manifest.ts                                       # M  guide, contract version
│   └── test/contract.test.ts                                 # M  guide loads; URLs and fields match
├── github-login/
│   ├── docs/user-guides/sign-in-github.md                    # A  GitHub login guide
│   ├── src/login.ts                                          # M  reads the guide
│   └── test/contract.test.ts                                 # M  guide loads; URLs and fields match
├── gitlab-login/
│   ├── docs/user-guides/sign-in-gitlab.md                    # A  GitLab login guide
│   ├── src/login.ts                                          # M  reads the guide
│   └── test/contract.test.ts                                 # M  guide loads; URLs and fields match
├── google-login/
│   ├── docs/user-guides/sign-in-google.md                    # A  Google login guide
│   ├── src/manifest.ts                                       # M  reads the guide
│   └── test/contract.test.ts                                 # A  guide loads; URLs and fields match
├── keycloak-login/
│   ├── docs/user-guides/sign-in-keycloak.md                  # A  Keycloak login guide
│   ├── src/manifest.ts                                       # M  reads the guide
│   └── test/contract.test.ts                                 # A  guide loads; URLs and fields match
└── oidc-login/
    ├── docs/user-guides/sign-in-oidc.md                      # A  OpenID Connect login guide
    ├── src/manifest.ts                                       # M  reads the guide
    └── test/contract.test.ts                                 # A  guide loads; URLs and fields match
```

```text
packages/plugin-sdk/
├── src/
│   ├── manifest.ts                    # M  method guide, redirect callback
│   ├── login.ts                       # M  guide
│   ├── login.test.ts                  # M  schema cases
│   ├── agent.ts                       # M  guide per credential type, noCredentialGuide
│   ├── agent.test.ts                  # M  schema cases
│   ├── version.ts                     # M  contract 2.21.0
│   └── testkit/checks.ts              # M  checks for the new fields
└── test/schemas.test.ts               # M  schema cases
packages/contracts/
└── src/schemas/
    ├── providers.ts                   # M  guide, callback
    ├── providers.test.ts              # M  schema cases
    ├── plugins.ts                     # M  AgentPluginDto credential type guide, noCredentialGuide
    ├── plugins.test.ts                # M  schema cases
    ├── login-methods.ts               # M  LoginPluginDto.guide
    └── login-methods.test.ts          # M  schema cases
packages/core/
├── src/providers/
│   ├── guide.ts                       # A  placeholder fill and callback URL helper
│   ├── to-dto.ts                      # M  guide and callback on the DTO
│   └── index.ts                       # M  exports
└── test/providers/to-dto.test.ts      # M  substitution and callback cases
apps/api/
├── src/
│   ├── connections/connections.service.ts     # M  uses the shared callback helper
│   ├── plugins/plugins.service.ts             # M  maps guide
│   └── login-methods/login-methods.service.ts # M  maps guide
└── test/providers.int.test.ts         # M  guide and callback in responses
apps/web/
├── e2e/
│   ├── mock/user-guides.spec.ts       # A  guide link, dialog, callback URL
│   ├── mock/setup-agent.spec.ts       # M  guide on the agent step
│   └── local/user-guides.spec.ts      # A  guides served by the real API
└── src/
    ├── components/
    │   ├── GuideLink.tsx              # A  description and button
    │   ├── GuideLink.module.css       # A
    │   ├── GuideLink.stories.tsx      # A
    │   ├── GuideLink.test.tsx         # A
    │   ├── GuideDialog.tsx            # A  dialog with lazy Markdown body
    │   ├── GuideDialog.module.css     # A
    │   ├── GuideDialog.stories.tsx    # A
    │   ├── GuideDialog.test.tsx       # A
    │   ├── markdownParts.tsx          # A  guide renderer, with Link and ImageAsText moved out of SkillPreview
    │   ├── SkillPreview.tsx           # M  imports them
    │   ├── index.ts                   # M  exports GuideLink and GuideDialog
    │   ├── ConnectPane.tsx            # M  guide line, callback URL, Escape
    │   ├── ConnectPane.module.css     # M
    │   ├── ConnectPane.stories.tsx    # M
    │   ├── ConnectPane.test.tsx       # M
    │   ├── LoginMethodDialog.tsx      # M  guide line, slug fill, Escape
    │   ├── LoginMethodDialog.module.css   # M
    │   ├── LoginMethodDialog.stories.tsx  # M
    │   ├── LoginMethodDialog.test.tsx     # A
    │   ├── AgentPane.tsx              # M  guide line
    │   ├── AgentPane.module.css       # M
    │   ├── AgentPane.stories.tsx      # M
    │   └── AgentPane.test.tsx         # M
    ├── screens/
    │   ├── Setup2.tsx                 # M  guide line on the agent step
    │   ├── setup.stories.tsx          # M
    │   ├── setup.test.tsx             # M  guide on the agent step
    │   ├── connections.stories.tsx    # M
    │   └── platform.stories.tsx       # M
    ├── app/routes/o.$org.projects.new.$step.tsx  # M  kindViewsOf carries guide
    ├── features/platform/
    │   ├── loginMethods.ts            # M  carries guide
    │   └── loginMethodViews.ts        # M  carries guide
    ├── mocks/
    │   ├── guides.ts                  # A  draft guide text for stories
    │   ├── index.ts                   # M  exports the story fixtures
    │   ├── types.ts                   # M  guide, noCredentialGuide on AgentKindView
    │   ├── agent.ts                   # M  sample guides on the mock agent kinds
    │   └── dto/
    │       ├── providers.ts           # M  sample guide and callback
    │       ├── loginMethods.ts        # M  sample guide
    │       └── plugins.ts             # M  sample guide
    └── provider-agnostic.test.ts      # M  guards GuideDialog
docs/
├── user-guides/README.md              # A  "I want to connect X": who does it, and the link
├── runbooks/
│   ├── connect-github-app-local.md    # M  connections callback URL in the table, guide link
│   ├── connect-gitlab.md              # M  guide link; content kept
│   ├── connect-jira.md                # M  guide link; content kept
│   ├── connect-trello.md              # M  guide link; content kept
│   ├── platform-setup.md              # M  guide links; content kept
│   └── tests-and-e2e.md               # M  section 3a: GitHub plugin stack for the local spec
└── adr/
    ├── 0101-web-app.md                # M  guide dialog uses Streamdown
    ├── 0103-identity-sign-in-and-orgs.md          # M  login manifest guide
    └── 0105-provider-plugins-and-connections.md   # M  manifest guide, callback, 2.21.0
scripts/
├── ci-changes.ts                      # M  plugin guides and docs/user-guides count as code
├── ci-changes.test.ts                 # M  that case
└── user-guides-index.test.ts          # A  index links resolve and every plugin guide is listed
```

### Third-party libraries

| Library | New or existing | Used for | Approval |
| ------- | --------------- | -------- | -------- |
| `streamdown` | existing (`apps/web`) | rendering the guide | existing |
| `node:fs` | built in | reading the guide files | existing |

### Services and integrations

| Service | New or existing | How it is used |
| ------- | --------------- | -------------- |
| None | | No service is added or called |

### Configuration

No config change. The existing `PUBLIC_ORIGIN` is used.

### Other decisions

- No workflow or activity change; the worker only loads the plugin packages, so it reads the guide files at boot too. No runner or Kubernetes change. No events or live updates. No secrets are read or written.
- A missing guide file fails at API and worker boot and in the plugin's tests; it is treated as a build error. No guide in a DTO means no link in the web app. No logs or metrics are added.
- Sensitive path: building the connect callback URL (connections/auth), so the PR is `review:sensitive`. The public first-run setup response gains static text only.
- No new ADR. ADR-0101, ADR-0103 and ADR-0105 are updated in the same PR.

## UI and Storybook

Screens and components this changes:

- **Connections** (`/o/$org/p/$project/desk/connections`), connect pane (Add, Reconnect): guide line on the choose step, directly under the method cards (one is always selected, the first by default, and the link follows the selection), and at the top of the fields step, including Reconnect on the saved method; none on the plugin picker or the waiting step. GitHub App fields step, add and reconnect: callback URL with Copy (`CopyValue`, with its existing failed message when copy is refused). No new permission-denied state.
- **Connections**, GitHub App fields note: adds organization permission Members: read, and the webhook sentence changes (see Copy).
- **Connections**, agent pane, add and edit: guide line directly under the Authentication control, above API address and Credential, and in the same place when the control is absent (saved state). It follows the selected type: the saved type, Replace's type choice, and back to the saved type on Cancel. View: it sits right after the fieldset, because inside the disabled fieldset the button would be disabled. No line before a provider is picked, or in the "gone" state.
- **Project setup agent step** (`screens/Setup2.tsx`): guide line directly under "Credential type" once a provider is picked, enabled even when the person cannot change agents.
- **Login method dialog** (platform login methods) and the embedded first-run form (`components/FirstRunSetup.tsx`): guide line on the fields step, not on the pick step, above the existing "Before you start" steps, callback URL and provider docs link, which stay. `SetupGuidance` is unchanged.
- **New `components/GuideLink`:** description and a small button, wrapping on narrow widths, with its own CSS module.
- **New `components/GuideDialog`:** `ds` Dialog, width 720, footer Close, Markdown body loaded lazily from `components/markdownParts.tsx`, with a Skeleton (8 text lines) while loading and an error with Try again (the pattern of `SkillTemplatePreview` and `SkillPreviewPane`). States: loading, ready, error. There is no empty state: with no guide there is no link.

Rendering: the guide goes through the sanitising Markdown pipeline (ADR-0101): `skipHtml`, images never fetched, links open in a new tab with `noopener`. The guide renderer is the default export of `markdownParts.tsx`, which also holds `Link` and `ImageAsText` (shared with `SkillPreview`). Code blocks and long commands wrap inside the dialog, each line of a block on its own line. Guides have no images and only full `https` links. There are no copy buttons inside a guide; values are selectable text in code spans. The guide button stays enabled while the form is saving.

Behaviour and accessibility:

- Dialog open state is local, not in the URL; `?add`, `?edit` and `?reconnect` are untouched.
- The guide button is a real button. The Dialog gives `role=dialog`, a focus trap and focus return.
- Escape closes only the guide. The outer connect pane or dialog ignores Escape and close while the guide is open, and `GuideDialog` is rendered as a sibling of the outer dialog, not inside it.
- The scrolling guide region is focusable (`tabIndex 0`, labelled) and first, so focus does not jump to a link in the middle. Markdown headings start at h3 under the dialog h2 (`#` and `##` become h3, `###` h4, and so on). The scrolling region is labelled "Guide".
- Design tokens only, in a CSS module; spacing as in ConnectPane `.note`/`.origin` and the SkillPreview body styles.
- The dialog is full width below 640px, the body scrolls with the title, and the footer Close is fixed. Wide tables and long URLs scroll or wrap inside the dialog and never widen it.

User flows:

1. Open a form and read the one-line description.
2. Press "Read the setup guide"; the dialog shows the selected choice's guide with the real address filled in.
3. Close or press Escape; the form is as it was, with typed values intact and focus on the button.

If the guide cannot be loaded, the dialog shows a banner with Try again and the form is untouched. Provider errors (such as `redirect_uri`) stay as today; the guide lists the fixes, and there is no new error UI.

Copy:

| Where | Text |
| ----- | ---- |
| Guide line | "Not sure what to set up at {name}?" |
| Guide button | "Read the setup guide" |
| Dialog title | "{name} setup guide: {choice label}" when the plugin has two or more choices, else "{name} setup guide"; OpenCode with nothing selected: "OpenCode setup guide: No sign-in" |
| Dialog footer | "Close" |
| Loading (screen reader) | "Loading the guide" |
| Load error | "Could not load the guide" and "Try again" |
| Callback label | "Callback URL" |
| Callback help (from the manifest) | "Add it as a Callback URL in your GitHub App if you fill in Client ID and Client secret." |
| Added to the GitLab token help | "A group access token connects, but runs cannot use it." |
| GitHub App note, webhook sentence | "For webhooks, connect first, then use Configure webhook and subscribe to Issue comments." (replaces "Subscribe to the Issue comment webhook event if you want webhook-based updates.") |
| GitHub App note, added | organization permission Members: read |
| GitHub App note, as drawn | "The App must be installed on the GitHub account that owns the repositories you want to use. Grant the App these repository permissions: Contents (Read and write), Issues (Read and write), and Pull requests (Read and write), and this organization permission: Members: read. For webhooks, connect first, then use Configure webhook and subscribe to Issue comments." |
| Dialog region label | "Guide" |

No other existing copy is rewritten.

What the stories show:

| State | Stories |
| ----- | ------- |
| Guide line, default and long plugin name | GuideLink `Default`, `LongName` |
| Dialog: ready, title naming the choice, loading, load error, phone width with a wide table and a long URL, commands in code blocks | GuideDialog `Default`, `WithChoice`, `Loading`, `LoadError`, `LongContent`, `CodexSignInFile`, `OpenCodeCredentialsFile` |
| Connect pane: line on the choose and fields steps, callback URL, reconnect, guide open, no guide, guide per method | ConnectPane `MethodChoice`, `Fields`, `AppFields`, `AppReconnect`, `Reconnect`, `GuideOpen`, `NoGuide`, `GitHubAppGuide`, `GitHubTokenGuide`, `GitLabBotGuide`, `GitLabTokenGuide` |
| Agent pane: guide per credential type and none, add, edit, read-only, no guide | AgentPane `AddClaudeCode`, `EditClaudeCode`, `ReadOnly`, `ReadOnlyGuideOpen`, `NoGuide`, `GuideClaudeSubscription`, `GuideClaudeApiKey`, `GuideCodexSignInFile`, `GuideCodexApiKey`, `GuideOpenCodeNoSignIn`, `GuideOpenCodeCredentialsFile`, `GuideOpenCodeEndpoint` |
| Login form: line, stored secret, first-run embedded, guide open with the typed slug, no guide | LoginMethodDialog `FieldsGithub`, `EditStoredSecret`, `Embedded`, `GuideOpen`, `NoGuide` |
| Project setup agent step: line, guide open, other credential type, no guide | Setup `Setup2AgentClaude`, `Setup2AgentGuideOpen`, `Setup2AgentGuideTypeSwitch`, `Setup2AgentNoGuide` |
| Screens | Connections `ProjectConnectionsConnectMethod`, `ProjectConnectionsConnectFields`, `ProjectConnectionsReconnectFields`; Platform `PlatformLoginMethodsEdit` |

The guide text in the stories (`mocks/guides.ts`) is a draft. It carries "(to be checked)" marks: the guide writer verifies each of those points against the official docs before it goes into a plugin's guide file, and no such mark ships. The drafts are not the source of required content; the business rules are. The stories declare local types for the new fields (`GuidedConnectMethod`, `GuidedProviderDto`, `GuidedLoginPluginView`) because the contracts do not have them yet.

Next stories: `apps/web/design/next-stories/plugin-user-guides/`: `Next/plugin-user-guides/Components/GuideLink#Default`, `Next/plugin-user-guides/Components/GuideLink#LongName`, `Next/plugin-user-guides/Components/GuideDialog#Default`, `Next/plugin-user-guides/Components/GuideDialog#WithChoice`, `Next/plugin-user-guides/Components/GuideDialog#Loading`, `Next/plugin-user-guides/Components/GuideDialog#LoadError`, `Next/plugin-user-guides/Components/GuideDialog#LongContent`, `Next/plugin-user-guides/Components/GuideDialog#CodexSignInFile`, `Next/plugin-user-guides/Components/GuideDialog#OpenCodeCredentialsFile`, `Next/plugin-user-guides/Components/ConnectPane#MethodChoice`, `Next/plugin-user-guides/Components/ConnectPane#Fields`, `Next/plugin-user-guides/Components/ConnectPane#AppFields`, `Next/plugin-user-guides/Components/ConnectPane#AppReconnect`, `Next/plugin-user-guides/Components/ConnectPane#Reconnect`, `Next/plugin-user-guides/Components/ConnectPane#GuideOpen`, `Next/plugin-user-guides/Components/ConnectPane#NoGuide`, `Next/plugin-user-guides/Components/ConnectPane#GitHubAppGuide`, `Next/plugin-user-guides/Components/ConnectPane#GitHubTokenGuide`, `Next/plugin-user-guides/Components/ConnectPane#GitLabBotGuide`, `Next/plugin-user-guides/Components/ConnectPane#GitLabTokenGuide`, `Next/plugin-user-guides/Components/AgentPane#AddClaudeCode`, `Next/plugin-user-guides/Components/AgentPane#EditClaudeCode`, `Next/plugin-user-guides/Components/AgentPane#ReadOnly`, `Next/plugin-user-guides/Components/AgentPane#ReadOnlyGuideOpen`, `Next/plugin-user-guides/Components/AgentPane#NoGuide`, `Next/plugin-user-guides/Components/AgentPane#GuideClaudeSubscription`, `Next/plugin-user-guides/Components/AgentPane#GuideClaudeApiKey`, `Next/plugin-user-guides/Components/AgentPane#GuideCodexSignInFile`, `Next/plugin-user-guides/Components/AgentPane#GuideCodexApiKey`, `Next/plugin-user-guides/Components/AgentPane#GuideOpenCodeNoSignIn`, `Next/plugin-user-guides/Components/AgentPane#GuideOpenCodeCredentialsFile`, `Next/plugin-user-guides/Components/AgentPane#GuideOpenCodeEndpoint`, `Next/plugin-user-guides/Components/LoginMethodDialog#FieldsGithub`, `Next/plugin-user-guides/Components/LoginMethodDialog#EditStoredSecret`, `Next/plugin-user-guides/Components/LoginMethodDialog#Embedded`, `Next/plugin-user-guides/Components/LoginMethodDialog#GuideOpen`, `Next/plugin-user-guides/Components/LoginMethodDialog#NoGuide`, `Next/plugin-user-guides/Screens/Setup#Setup2AgentClaude`, `Next/plugin-user-guides/Screens/Setup#Setup2AgentGuideOpen`, `Next/plugin-user-guides/Screens/Setup#Setup2AgentGuideTypeSwitch`, `Next/plugin-user-guides/Screens/Setup#Setup2AgentNoGuide`, `Next/plugin-user-guides/Screens/Connections#ProjectConnectionsConnectMethod`, `Next/plugin-user-guides/Screens/Connections#ProjectConnectionsConnectFields`, `Next/plugin-user-guides/Screens/Connections#ProjectConnectionsReconnectFields`, `Next/plugin-user-guides/Screens/Platform#PlatformLoginMethodsEdit`

**Blocker: stories first.** The plan's first task promotes the next stories into `apps/web/src`; before it is done, no task that implements this UI in `apps/web/src/{app,features}` or wires it to data starts. No UI implementation work begins until that is done.

## Testing

Confirmed by the human at planning time.

| Rule | Behaviour | Layer | Where the test lives | E2E env |
| ---- | --------- | ----- | -------------------- | ------- |
| BR-1 | Guide line on Add connection, for the selected method | component/story, e2e | ConnectPane tests and stories (radio follows the selection on choose and fields); `e2e/mock/user-guides.spec.ts` | mock |
| BR-2 | Guide line on reconnect, for the saved method | component/story, e2e | ConnectPane tests (reconnect uses the saved method); `e2e/mock/user-guides.spec.ts` | mock |
| BR-3 | Button opens the selected choice's guide, formatted, with the choice named | component/story, e2e | GuideDialog and ConnectPane tests; `e2e/mock/user-guides.spec.ts` | mock |
| BR-4 | Close and Escape keep the pane and typed values | component, e2e | ConnectPane tests; `e2e/mock/user-guides.spec.ts` | mock |
| BR-5 | GitHub App callback URL with Copy, equal to the `redirect_uri` sent; not shown for the token method | unit, integration, component, e2e | `packages/core` unit (one helper); `apps/api` int (equals the connect start's `redirect_uri`, GitHub plugin in the test host); `ConnectPane.test.tsx`; `e2e/mock/user-guides.spec.ts` (clipboard permission); `e2e/local/user-guides.spec.ts` | mock, local |
| BR-6 | `<PUBLIC_ORIGIN>` filled, trailing slash stripped; `<slug>` and `<KEY>` left as written by the server | unit, integration, e2e | `packages/core` unit; `apps/api` int (each choice's guide with the origin filled, in the catalog, available-plugins and login-plugins responses); `e2e/local/user-guides.spec.ts` (both GitHub methods, both credential types of one agent, a login guide) | local |
| BR-7 | Guide on login method add and edit; changing the login method changes the guide | component/story, e2e | LoginMethodDialog tests; `e2e/mock/user-guides.spec.ts` | mock |
| BR-8 | Slug in the guide matches the form | component, e2e | LoginMethodDialog tests; `e2e/mock/user-guides.spec.ts` | mock |
| BR-9 | Guide on first-run setup | component, e2e | LoginMethodDialog tests; `e2e/mock/user-guides.spec.ts` | mock |
| BR-10 | Guide follows the chosen agent and credential choice (saved choice when saved) | component, route or view test (`kindViewsOf` carries `guide`), e2e | AgentPane (segmented control, replace type switch, view uses the saved type) and Setup2 (type pick) tests; `e2e/mock/user-guides.spec.ts` (agent pane add and view, switching for the 3 agents), `e2e/mock/setup-agent.spec.ts` (setup step); `e2e/local/user-guides.spec.ts` (both credential types of one agent) | mock, local |
| BR-11 | No guide for a plugin or choice: no line or button, never a sibling's guide | component, e2e | GuideLink and form tests; `e2e/mock/user-guides.spec.ts` | mock |
| BR-12 | Guide never shows typed values | component, e2e | GuideDialog and form tests; `e2e/mock/user-guides.spec.ts` | mock |
| BR-13 | Every choice guide: required sections; its own field labels, scopes and URLs match the manifest | unit, PR review | `plugins/*/test/contract.test.ts`: every method and credential type has a guide, and no two in one plugin are the same text | — |
| BR-14 | No operator, `.env` or code terms | unit, PR review | one test per plugin in `plugins/*/test` | — |
| BR-15 | Guide links open in a new tab | component, e2e | GuideDialog test; `e2e/mock/user-guides.spec.ts` (asserted by `href`, never followed) | mock |
| BR-16 | GitLab group token help | unit | `plugins/gitlab-scm/test/contract.test.ts` | — |
| BR-18 | Load failure shows Try again; form untouched | component | GuideDialog test | — |
| BR-19 | GitHub App note lists Members: read | unit | `plugins/github-scm/test/contract.test.ts` | — |
| BR-20 | Provider docs section with absolute `https` links and a checked date (YYYY-MM-DD); text matches the docs | unit, PR review | per-guide test in `plugins/*/test`; research while writing, re-read in review, with each guide's links and date listed in the PR | — |
| BR-21 | Guide button enabled in the read-only agent view | component, e2e | AgentPane test with mode `view`; `e2e/mock/user-guides.spec.ts` with a replaced access answer holding `agent:read` but not `agent:update` (the pattern in `e2e/mock/desk-access.spec.ts`); a viewer with no access stays the existing case there | mock |
| BR-22 | Reworded webhook sentence, and no subscribe-at-creation text | unit | `plugins/github-scm/test/contract.test.ts` | — |
| BR-23 | GitHub App guide: where to create the App for organization repositories | unit, PR review | `plugins/github-scm/test/contract.test.ts` | — |
| BR-24 | GitHub App guide: Homepage URL value | unit, PR review | `plugins/github-scm/test/contract.test.ts` | — |
| BR-25 | GitHub App guide: Setup URL is optional | unit, PR review | `plugins/github-scm/test/contract.test.ts` | — |
| BR-26 | GitLab guides: plan per token type, with checked date | unit, PR review | `plugins/gitlab-scm/test/contract.test.ts` | — |
| BR-27 | Both GitLab guides: webhook version, settings and polling fallback | unit, PR review | `plugins/gitlab-scm/test/contract.test.ts` | — |
| BR-28 | Both GitLab guides: internal note reply warning | unit, PR review | `plugins/gitlab-scm/test/contract.test.ts` | — |
| BR-29 | Both GitLab guides: self-hosted address rules, and no `GITLAB_BASE_URL` | unit, PR review | `plugins/gitlab-scm/test/contract.test.ts` | — |
| BR-30 | Both GitLab guides: common errors | unit, PR review | `plugins/gitlab-scm/test/contract.test.ts` | — |
| BR-31 | Jira guide: board only, Atlassian Cloud only | unit, PR review | `plugins/jira-tracker/test/contract.test.ts` | — |
| BR-32 | Jira guide: common errors | unit, PR review | `plugins/jira-tracker/test/contract.test.ts` | — |
| BR-33 | Trello guide: board only | unit, PR review | `plugins/trello-tracker/test/contract.test.ts` | — |
| BR-34 | Trello guide: app, API key and Allowed origins | unit, PR review | `plugins/trello-tracker/test/contract.test.ts` | — |
| BR-35 | Trello guide: common errors | unit, PR review | `plugins/trello-tracker/test/contract.test.ts` | — |
| BR-36 | GitHub sign-in guide: an OAuth App, not the project's GitHub App | unit, PR review | `plugins/github-login/test/contract.test.ts` | — |
| BR-37 | Sign-in guides: verified email and invitation | unit, PR review | `test/contract.test.ts` in `github-login`, `gitlab-login`, `google-login`, `keycloak-login`, `oidc-login` | — |
| BR-38 | Both Claude Code guides: optional public `https` API address | unit, PR review | `plugins/claude-agent/test/contract.test.ts` | — |
| BR-39 | Codex guides: refresh token (file guide), and the models that need an API key in both (derived from the models labelled "(API key only)" in the manifest) | unit, PR review | `plugins/codex-agent/test/contract.test.ts` | — |
| BR-40 | OpenCode file guide: file providers (matching `credentials-file.ts`); endpoint guide: endpoint rules | unit, PR review | `plugins/opencode-agent/test/contract.test.ts` | — |
| BR-41 | The six credential guides: the credential is secret and never shown again | unit, PR review | `test/contract.test.ts` in `claude-agent`, `codex-agent`, `opencode-agent` | — |
| BR-42 | All seven agent guides: how that choice is billed | unit, PR review | `test/contract.test.ts` in `claude-agent`, `codex-agent`, `opencode-agent` | — |
| BR-43 | Changing the method radio changes the guide | component, e2e | ConnectPane tests; `e2e/mock/user-guides.spec.ts` (GitHub and GitLab) | mock |
| BR-44 | Switching the credential choice changes the guide, and back restores it | component, e2e | AgentPane and Setup2 tests; `e2e/mock/user-guides.spec.ts` | mock |
| BR-45 | OpenCode with nothing selected opens the no sign-in guide | component, e2e | AgentPane and Setup2 tests; `e2e/mock/user-guides.spec.ts` | mock |
| BR-46 | A choice's guide has only its own setup (for example, the token guide has no "Private key" or "App ID", and the App guide no token fields) | unit | `plugins/*/test/contract.test.ts` | — |
| BR-47 | Every choice guide: each value the manifest asks for (field labels, credential value labels) has its own steps to get it | unit, PR review | `plugins/*/test/contract.test.ts` (list taken from the manifest) | — |
| BR-48 | Codex file guide: install and sign-in commands | unit, PR review | `plugins/codex-agent/test/contract.test.ts` | — |
| BR-49 | Codex file guide: `auth.json` location and command to show it | unit, PR review | `plugins/codex-agent/test/contract.test.ts` | — |
| BR-50 | Codex file guide: what to do when the file is missing | unit, PR review | `plugins/codex-agent/test/contract.test.ts` | — |
| BR-51 | Codex file guide: paste the whole ChatGPT sign-in file | unit, PR review | `plugins/codex-agent/test/contract.test.ts` | — |
| BR-52 | Codex and OpenCode file guides: do not reuse the sign-in elsewhere | unit, PR review | `plugins/codex-agent/test/contract.test.ts`, `plugins/opencode-agent/test/contract.test.ts` | — |
| BR-53 | OpenCode file guide: install commands | unit, PR review | `plugins/opencode-agent/test/contract.test.ts` | — |
| BR-54 | OpenCode file guide: sign-in commands | unit, PR review | `plugins/opencode-agent/test/contract.test.ts` | — |
| BR-55 | OpenCode file guide: export command | unit, PR review | `plugins/opencode-agent/test/contract.test.ts` | — |
| BR-56 | OpenCode file guide: what to do when export fails | unit, PR review | `plugins/opencode-agent/test/contract.test.ts` | — |
| BR-57 | Claude subscription guide: the command that prints the token | unit, PR review | `plugins/claude-agent/test/contract.test.ts` | — |
| BR-58 | API key guides: where each key is created | unit, PR review | `plugins/claude-agent/test/contract.test.ts`, `plugins/codex-agent/test/contract.test.ts`, `plugins/opencode-agent/test/contract.test.ts` | — |
| BR-59 | GitHub guides: the page for each value | unit, PR review | `plugins/github-scm/test/contract.test.ts` | — |
| BR-60 | GitLab guides: the page for each token type and the signing token | unit, PR review | `plugins/gitlab-scm/test/contract.test.ts` | — |
| BR-61 | Jira guide: where each value comes from | unit, PR review | `plugins/jira-tracker/test/contract.test.ts` | — |
| BR-62 | Trello guide: where each value comes from | unit, PR review | `plugins/trello-tracker/test/contract.test.ts` | — |
| BR-63 | Sign-in guides: the provider console path for each field | unit, PR review | `test/contract.test.ts` in the five `*-login` plugins | — |
| BR-64 | Connector guides: where the webhook secret comes from | unit, PR review | `plugins/github-scm/test/contract.test.ts`, `plugins/gitlab-scm/test/contract.test.ts`, `plugins/jira-tracker/test/contract.test.ts`, `plugins/trello-tracker/test/contract.test.ts` | — |
| — | Every guide is safe to render: no bare `<...>` outside code, links absolute `https`, no images, no credential-shaped text | unit | per-plugin guide tests | — |
| — | Manifest and DTO schemas: optional `guide` per method and per credential type, `noCredentialGuide`, login `guide`, 40,000 cap, `callback` | unit, contract | plugin-sdk schema and testkit tests; contracts schema tests | — |
| — | The index links resolve and it lists every Markdown file under `plugins/*/docs/user-guides` (no fixed number) | unit | `scripts/user-guides-index.test.ts` | — |
| — | GitHub runbook callback row | review | PR review | — |
| — | A change to a plugin guide or to `docs/user-guides/**` alone runs the tests | unit | `scripts/ci-changes.test.ts` | — |

Bug fix: a new case in `ConnectPane.test.tsx`, "GitHub App shows the connections callback URL with Copy", which fails today.

The GitHub cases (both methods) in `e2e/local/user-guides.spec.ts` run on a stack with `PROVIDER_PLUGINS=github-code,github-board` plus the `.env.example` list. They always run, and on a stack without the GitHub add-ons they fail with a message that says so. They never submit to GitHub. CI does not run them. `docs/runbooks/tests-and-e2e.md` §3a documents it, following the pattern of `plugin-removed.spec.ts`.

### Not provable by e2e

- BR-13, BR-14, BR-46: guide content; unit tests and PR review.
- BR-16, BR-19, BR-22: static manifest text shown by field help and note rendering that is already covered; plugin contract tests.
- BR-18: a chunk-load failure; component test.
- BR-23 to BR-42: written guide content. The plugin contract tests assert the required facts as fixed values or terms, not whole sentences, and derive a fact from code where code holds it; truth against the provider docs is checked by research and PR review (no network). The behaviour claims behind BR-39 (no refresh token) and BR-41 (never shown again) are re-checked against the code in review; no product behaviour changes. The guides stay under the 40,000 cap (schema test).
- BR-47 to BR-64: written content. Commands and file locations are asserted as exact strings inside code spans, taken from these rules, so a paraphrase cannot lose them. Commands are not run in tests (no vendor CLI in CI, no new dependency); they are checked against the official docs, with the date, by research and PR review.
- BR-20: needs the internet; per-guide unit test and PR review. There is no live provider walkthrough and no link checker in tests or CI.
- Behaviours with no rule (safe rendering, schemas, index links, runbook row, CI classification): the unit, contract or review layer in the table.

### Fakes and fixtures

Existing MSW and the API test host. `guide` and `callback` are added to `apps/web/src/mocks/dto/{providers,loginMethods,plugins}.ts` and `mocks/agent.ts`, with distinct guide text per choice; the stories' draft text is in `mocks/guides.ts`. Local e2e uses `helpers.ts`. Tests use `findBy*` for the lazy Markdown body, and the clipboard is stubbed or granted. No clocks.

### Security tests

- No new route, so no path-id tests. The human decided that the five changed responses get no new access tests: authorization is unchanged, and the existing ones are relied on (`providers.int.test.ts`, `plugin-management.int.test.ts`, `login-methods.int.test.ts`, `authz.int.test.ts`, `login-setup.int.test.ts`). The PR says so. The API integration test still asserts `guide` and `callback` in the responses, as content.
- GuideDialog component test: no raw HTML and no `javascript:` link runs.
- Per-plugin guide tests: no credential-shaped text.

### Coverage risks

The 80% changed-line gate is covered by the tests above. Markdown is not measured. No threshold changes.

## Today and what to build

Confirmed by the human at planning time. Checked against the code at `cbb645c1`.

### Today

| Part of the requirement | Today | What the code does now | Where |
| ----------------------- | ----- | ---------------------- | ----- |
| Connection guides | partial | Only developer and operator runbooks; manifests point `docsUrl` at them. The GitHub one is localhost-only, and its table lists only the sign-in callback | `docs/runbooks/connect-github-app-local.md:14` |
| Login guides | missing | 3 to 5 guidance steps and an external `docsUrl` | `plugins/github-login/src/login.ts:49` |
| Agent guides | missing | One `help` line per credential type; no `docsUrl` or guidance | `plugins/claude-agent/src/manifest.ts:11` |
| Index page | missing | The only index is for operators | `docs/runbooks/README.md` |
| Guide link on forms | missing | `ConnectPane` never uses `docsUrl`; agent forms have no link; the login form links to the provider only | `apps/web/src/components/ConnectPane.tsx:407` |
| GitHub callback URL with Copy | missing | The server computes it, but no DTO carries it | `apps/api/src/connections/connections.service.ts:258` |
| GitLab form says group tokens cannot run | missing | Help offers group tokens; runs refuse them | `plugins/gitlab-scm/src/manifest.ts:20`, `plugins/gitlab-scm/src/code.ts:256` |
| GitHub runbook lists the connections callback | missing | The table lists sign-in only; the connections callback is in prose further down | `docs/runbooks/connect-github-app-local.md:14` |
| Guide content, checked against the latest official docs, with no operator details or real credentials | missing | No `plugins/*/docs` folder exists | `plugins/` |

### Work items

| Id | Build or change | Today | Where | For |
| -- | --------------- | ----- | ----- | --- |
| WI-1 | Change: optional `connect[].guide`, `credentialTypes[].guide`, `capabilities.noCredentialGuide` and login `guide` (each max 40,000; no provider root `guide`); optional `callback {label, help}` on the redirect method; `CONTRACT_VERSION` 2.21.0 and the literal connector manifest versions; testkit | none of these fields | `packages/plugin-sdk`, connector manifests | BR-5, BR-11 |
| WI-2 | New: 18 guide files (`connect-<name>.md`, `sign-in-<name>.md`), each read by its manifest, written from the providers' latest official docs with no live-screen check; per-plugin content tests, including a provider docs section with absolute `https` links and a checked date | no guides | `plugins/*` | BR-13, BR-14, BR-15, BR-20, BR-23 to BR-42 (required content), BR-46, BR-47 to BR-64 |
| WI-3 | Change: `guide` per method on `ConnectMethodDto`, per credential type plus `noCredentialGuide` on `AgentPluginDto`, `guide` on `LoginPluginDto`; `callback {label, value, help}` on the redirect `ConnectMethodDto` | no such fields | `packages/contracts` | BR-1, BR-5, BR-7, BR-10 |
| WI-4 | Change: fill `<PUBLIC_ORIGIN>` (trailing slash stripped) per method and per credential type, and add one callback URL helper | `redirectUri` uses the raw origin | `packages/core` to-dto, `apps/api` connections, plugins and login-methods services | BR-5, BR-6 |
| WI-5 | Change: GitHub `callback` and note (Members: read, reworded webhook sentence); GitLab token help | none of this | `plugins/github-scm`, `plugins/gitlab-scm` | BR-5, BR-16, BR-19, BR-22 |
| WI-6 | New: `GuideLink`, `GuideDialog` (lazy; title names the choice), shared Markdown parts from `SkillPreview`; stories; guide fixtures in mocks; provider-agnostic guard list | none | `apps/web` | BR-3, BR-11, BR-12, BR-18 |
| WI-7 | Change: `ConnectPane` guide line following the selected method, callback `CopyValue`, ignore Escape while the guide is open | no link, no callback URL | `apps/web/src/components/ConnectPane.tsx` | BR-1 to BR-5, BR-43 |
| WI-8 | Change: guide line, `<slug>` filled as the form shows, Escape | no guide | `LoginMethodDialog`, `loginMethodViews.ts`, `loginMethods.ts` | BR-7, BR-8, BR-9 |
| WI-9 | Change: guide line following the selected credential choice, enabled in the read-only view; `guide` fields on `AgentKindView`, `kindViewsOf` | no guide | `AgentPane`, `Setup2`, setup step route, mocks | BR-10, BR-21, BR-44, BR-45 |
| WI-11 | New: `docs/user-guides/README.md` and its link test; GitHub runbook callback row; runbook links to the guides; `tests-and-e2e.md` §3a; ADR-0101, 0103, 0105 | no index | `docs/`, `scripts/` | index, runbook row, ADR updates |
| WI-12 | Change: `scripts/ci-changes.ts` counts `plugins/*/docs/**.md` and `docs/user-guides/**` as code, with a test | a Markdown-only change is "docs only" and runs no tests | `scripts/` | guides are product content the API serves; the index link test |

WI-10 is retired (BR-17 dropped); its id is not reused.

### Reuse

- `ds/Dialog` (width, focus trap, scrolling body): WI-6.
- `components/CopyValue`, already used by `ConnectPane`: WI-7.
- `components/SetupGuidance`: unchanged beside the new guide line, WI-8.
- Sanitised Streamdown rendering in `apps/web/src/components/SkillPreview.tsx:222`: WI-6.
- `toProviderDto` already takes `publicOrigin` (`packages/core/src/providers/to-dto.ts:5`); the login service already strips the trailing slash for `callbackUrl` (`login-methods.service.ts:106`): WI-4.
- Existing DTOs already reach every form: WI-3.

### Could break

- `ProviderDto` is also fetched by runs, run detail, the projects index, sources, connections, people and the shell, so every such response grows by the guide text: `/api/providers` carries 6 guides and available-plugins 13 plus the 6 connector ones, at an estimated 5 to 8 KB each about 40 KB and 100 KB uncompressed. Each guide is capped at 40,000 characters.
- Manifest schema changes reach the testkit and the fake plugin. They are additive only.
- `ProviderDto` fixtures and schema tests (`apps/web/src/mocks/dto`, `providers.test.ts`, `to-dto.test.ts`) are updated with the fields.
- Nested dialogs: each focus trap adds a document Escape listener, so without a guard Escape would close the guide and the pane or dialog under it, losing typed secrets. WI-7 and WI-8 guard it, with tests for BR-4.
- `ConnectField` is shared by `ConnectPane` and `LoginMethodDialog`.
- `provider-agnostic.test.ts` guards `ConnectPane` and the connections features; the new guide component joins the list.
- Tests pin the current `docsUrl` values; `docsUrl` is not changed.

### Rollout and setup

DTO fields are optional and the web parses with `z.object`, so either side may be replaced first. No database, workflow, run pod, env or Helm change. Writing the guides (WI-2) needs internet access to the providers' docs; tests and CI do not.

### Order and size

WI-1 and WI-3 first; then WI-2, WI-4, WI-5 and WI-6 to WI-9 in parallel. The UI blocker above applies to WI-7 to WI-9. Size: one PR is now close to 5,000 lines (guides about 1,500 to 2,200 lines, plus code and tests). If over, split: PR1 schema, DTOs, UI and callback URL (no guide means no link); PR2 the 18 guides and their content tests. The CI change (WI-12) and `review:sensitive` (callback URL) mean a human-reviewed PR.

### Checked

- The next stories show the screens, states and copy above; their guide text is a draft with "(to be checked)" marks, to be verified against official docs.
- Streamdown, run with a throwaway script: `<PUBLIC_ORIGIN>` stays as text; `<slug>` and `<KEY>` outside code are silently dropped, with or without `skipHtml`, and stay inside code; tables render; relative links resolve to the app root and `#anchor` links are rewritten, so cross-guide links and in-page anchors do not work; remote images are preloaded and the nginx CSP blocks them.
- `apps/web/Dockerfile` copies only `packages/contracts` and `apps/web`, so the web cannot bundle files from `plugins/`; guide text travels through the API.
- Worker workflows import only types from core, so `readFileSync` in a manifest does not reach the Temporal bundle. The plugin boundary allows Node built-ins (ADR-0105).
- GitLab self-hosted `GITLAB_BASE_URL` is operator configuration: the runbooks keep it and the guide links `connect-gitlab.md`.
- Two runbook statements are stale and guides must not copy them: `docs/runbooks/README.md:30` describes GitLab as an OAuth app and Jira as OAuth 2.0; `docs/runbooks/platform-setup.md:108` says connecting Jira tries to register a webhook.
- The existing access tests for the five changed responses are present (`providers.int.test.ts`, `plugin-management.int.test.ts`, `login-methods.int.test.ts`, `authz.int.test.ts`, `login-setup.int.test.ts`).
- No existing test or mock holds the old webhook sentence of the GitHub App note.
- Migration `0032_revoke_desk_reads_member_viewer.sql` removed `agent:read` from the built-in Member and Viewer roles.
- The facts behind BR-39 (ADR-0111; `sign-in.ts:24` requires `refresh_token`, and only OpenCode declares `checkedOnSave`), BR-40 (`opencode-agent/src/credentials-file.ts`) and BR-37 (ADR-0103; a `platform_admins` entry also admits a sign-up without an invitation, and claims about Agent Desk follow the code) were checked.
- The choices on each form were checked against the code: GitHub `app` and `token`, GitLab `bot` and `pat`, one each for Jira, Trello and every login method, Claude `oauth_token` and `api_key`, Codex `auth_json` and `api_key`, OpenCode `auth_json`, `api_key` or none (`AgentPane.tsx:127`, `Setup2.tsx:132`, `connections.tsx:495`).
- The runner pins are Codex 0.179.0, OpenCode 2.6.7 and Claude Code 2.1.357, while a person following a guide installs the latest version.
- Codex: at 0.179.0 `login --device-auth`, `login status` and a root `-c` on login exist; the official auth page (read 2026-12-29) gives the storage modes and `~/.codex/auth.json`, and device code must be enabled in ChatGPT security settings. BR-51 matches `sign-in.ts`.
- OpenCode: at 2.6.7 the OpenAI provider registers "Codex browser (legacy)" and "Codex device code (legacy)", matching `credentials-file.ts`; the install, export and key login commands match its docs (read 2026-12-29). The BR-54 warning about "Sign in with ChatGPT" was not confirmed for the pinned version. A separate data folder needs the same `XDG_DATA_HOME` and `--standalone` on login, export and list.
- Claude Code: the official authentication page matches BR-57.
- Not yet checked on an official page, to be confirmed while writing the guides (BR-20): the Anthropic Console key page, the OpenRouter key page, the console pages behind BR-58 to BR-64, the separate-folder sign-in with `XDG_DATA_HOME`, and `XDG_DATA_HOME` on Windows.
- No conflict between an ADR and the code was found.

## Agent calls

- Agent call: keep existing field help, notes, "Before you start" steps, callback URL and provider docs link; add the guide line above them and change only what is wrong (business, ui-ux: minimal change, no scope asked to shorten them).
- Agent call: the Sources page "Setup guide" link and the manifest `docsUrl` stay unchanged (business, architecture, ui-ux: the scope names the connect panes only, and a raw Markdown file on GitHub would show `<PUBLIC_ORIGIN>` and may not match the deployed version). So the runbooks keep their content and only gain links and, for GitHub, the connections callback URL.
- Agent call: the index is the repo file `docs/user-guides/README.md` linking to each plugin guide, with no in-app index screen (business, architecture, ui-ux: only per-form guides were asked for in the app).
- Agent call: guides are text only, with no screenshots or images (business: none asked; ui-ux: images would render as alt text).
- Agent call: guide links are full `https` links only (ui-ux: relative links break in the dialog).
- Agent call: the web replaces `<slug>` in a login guide with the form's current slug (architecture: the server cannot know it before save).
- Agent call: the server replaces `<PUBLIC_ORIGIN>` with `PUBLIC_ORIGIN`, trailing slashes stripped, not `window.location` (architecture: the web fills only `<slug>`, and pane, guide and `redirectUri` stay identical).
- Agent call: a guide is capped at 40,000 characters in the SDK schema (architecture: keeps catalog payloads small, with 6 guides on `/api/providers` and about 13 on available-plugins).
- Agent call: guide files are named `connect-<name>.md` (connections and agents, matching `docs/runbooks/connect-*.md`) and `sign-in-<name>.md` (login methods), (architecture: the human asked for more specific names).
- Agent call: one self-contained file per choice, with no include or shared-section mechanism (architecture: shared items such as user mapping repeat).
- Agent call: one guide per choice, not a list of guides per choice (architecture: later guides add files beside these).
- Agent call: OpenCode with no login picked opens a free-models guide (testing: it is a choice the form offers).
- Agent call: the guide line sits under the method cards or at the top of the fields on the connect pane, under the Authentication control on the agent pane (after the fieldset in view), and under "Credential type" in project setup (ui-ux: it sits beside the choice it follows).
- Agent call: move `Link` and `ImageAsText` from `SkillPreview` into a shared Markdown parts file (architecture: share instead of copying).
- Agent call: the dialog's open state is local, not in the URL (ui-ux: no requirement for a deep link).
- Agent call: no copy buttons inside a guide; values are selectable text in code spans (ui-ux: values only need to be selectable).
- Agent call: the guide button stays enabled while the form is saving (ui-ux: reading is harmless).
- Agent call: the copy strings in "UI and Storybook" (ui-ux: they follow the existing style).
- Agent call: whether a link is right and the text matches the provider's docs is checked by research while writing and re-read in PR review (testing: the human asked for no live check, and tests use no network).
- Agent call: `plugins/*/docs/**.md` counts as code in CI (testing: otherwise a guide-only change runs no tests; this is a CI change, so the PR waits for a human).
- Agent call: `docs/user-guides/**` also counts as code in CI (testing: otherwise an index-only edit skips the link test).
- Agent call: where the latest official provider docs differ from the issue's wording of a provider fact (plan, version, label), the guide follows the docs and the PR notes the difference; claims about Agent Desk behaviour are checked against the code (business: the human asked for guides that match the latest docs).
- Agent call: where code holds a required fact, the content test derives it instead of retyping it (testing: the guide cannot drift from the code).
- Agent call: the forbidden-terms list for BR-14 must not reject the required terms, such as public `https`, `auth.json`, `opencode auth export`, `~/.codex` and `CODEX_HOME` (testing: these are required guide content on the user's own machine).
- Agent call: the guides use a separate Codex folder and a separate OpenCode data folder for Agent Desk (business: the everyday sign-in is not copied or signed out).

## Open questions

None.

## E2E requirements

These rules are requirements. Each is what a user can see at the UI; the feature is done when every case below passes as an e2e spec. Derived from this spec's business rules and issue #751, not from the code.

Surface: UI (the change is seen on the web forms).

### Rules

| Id | Category | Rule | Source |
| --- | --- | --- | --- |
| BR-1 | happy path | When a project admin picks GitHub, GitLab, Jira or Trello in Add connection, the pane (method choice and fields) shows "Not sure what to set up at {name}?" with "Read the setup guide", for the method selected. | spec §Business rules > Rules |
| BR-2 | happy path | When the admin reconnects one of those connections, the pane shows the same line and button, for the saved method. | spec §Business rules > Rules |
| BR-3 | happy path | When the admin presses "Read the setup guide", a dialog shows the guide of the selected choice, formatted, and names that choice when the plugin has two or more. | spec §Business rules > Rules |
| BR-4 | state | When the guide is closed (Close or Escape), the form is still open with typed values (secrets included) intact. | spec §Business rules > Rules |
| BR-5 | happy path | When the admin is on the GitHub App fields (add or reconnect), the pane shows `<public address>/api/connections/github/callback` with Copy, whether or not Client ID is filled; Copy puts that exact text on the clipboard. The token method does not show it. | spec §Business rules > Rules |
| BR-6 | data | When a guide is shown, `<PUBLIC_ORIGIN>` reads as this deployment's public address with no trailing slash. | spec §Business rules > Rules |
| BR-7 | happy path | When a platform admin adds or edits a GitHub, GitLab, Google, Keycloak or OpenID Connect login method, the form offers that method's guide. | spec §Business rules > Rules |
| BR-8 | data | When the login guide is opened, its redirect URL is the one the form beside it shows (typed slug; empty slug: the method id; editing: the saved URL). | spec §Business rules > Rules |
| BR-9 | permission | When the first-run setup person fills the login method form, the same guide button and dialog work. | spec §Business rules > Rules |
| BR-10 | happy path | When an agent is picked on the Agent pane (add, edit, view) or the project setup agent step, the guide button opens the guide of the chosen agent and the selected credential choice (the saved choice for a saved credential). | spec §Business rules > Rules |
| BR-11 | edge | When a plugin or a choice has no guide, no line and no button are shown. | spec §Business rules > Rules |
| BR-12 | security | When values or secrets are typed in the form, the guide never shows them. | spec §Business rules > Rules |
| BR-13 | content | When a guide is opened, it shows each applicable item of "Every guide must have" (listed in issue #751) for its own choice, including whose name appears and one line on when the other choice fits, and the plugin's "Must explain" points; field names, permissions and URLs match the form. | spec §Business rules > Rules; issue #751 |
| BR-14 | content | When a guide is opened, it has no operator, `.env` or code details; a runbook is linked where needed. | spec §Business rules > Rules |
| BR-15 | happy path | When the admin follows a link in a guide, it opens in a new tab. | spec §Business rules > Rules |
| BR-16 | error | When the admin is on the GitLab Bot account field, the help says a group access token connects but runs cannot use it. | spec §Business rules > Rules |
| BR-18 | error | When the guide view cannot be loaded, the dialog says so with Try again; the form is untouched. | spec §Business rules > Rules |
| BR-19 | content | When the admin is on the GitHub App fields, the note also lists organization permission Members: read. | spec §Business rules > Rules |
| BR-20 | content | When a guide is opened, its provider steps and field names match the provider's latest official docs, and it links to those docs with the date checked. | spec §Business rules > Rules |
| BR-21 | permission | When a person can see a form but not change it (read-only agent view: `agent:read` without `agent:update`), the guide button is enabled and opens the guide. | spec §Business rules > Rules |
| BR-22 | content | When the admin is on the GitHub App fields, the note's webhook sentence reads "For webhooks, connect first, then use Configure webhook and subscribe to Issue comments." instead of asking to subscribe at App creation. | spec §Business rules > Rules |
| BR-23 | content | GitHub App guide: for organization repositories, create the App under the organization or allow installation on any account. | spec §Business rules > Rules |
| BR-24 | content | GitHub App guide: the value table gives Homepage URL = public address. | spec §Business rules > Rules |
| BR-25 | content | GitHub App guide: Setup URL is optional, the same URL as the connections Callback URL; without it Agent Desk finds the installation itself. | spec §Business rules > Rules |
| BR-26 | content | GitLab bot account guide: states the gitlab.com plan needed for service account, project and group tokens. GitLab personal access token guide: states the plan for personal tokens. | spec §Business rules > Rules |
| BR-27 | content | Both GitLab guides: webhook needs GitLab 19.1 or later; generate a signing token (`whsec_...`), tick Comments and Confidential comments, turn on SSL verification; older GitLab uses polling. | spec §Business rules > Rules |
| BR-28 | content | Both GitLab guides: warn that a reply to a command in an internal note is visible to everyone who can see the issue. | spec §Business rules > Rules |
| BR-29 | content | Both GitLab guides: a self-hosted address must be `https://` and publicly reachable; no operator setting named (BR-14), runbook linked. | spec §Business rules > Rules |
| BR-30 | content | Both GitLab guides: common errors with fixes for missing scope, expired token, wrong token type for the method. | spec §Business rules > Rules |
| BR-31 | content | Jira guide: says Jira is a board only and Atlassian Cloud only. | spec §Business rules > Rules |
| BR-32 | content | Jira guide: errors with fixes for email or token refused (Jira does not say which), account locked by a CAPTCHA, site address with a path. | spec §Business rules > Rules |
| BR-33 | content | Trello guide: says Trello is a board only. | spec §Business rules > Rules |
| BR-34 | content | Trello guide: create an app ("doesn't use Power-up capabilities"), generate an API key, add the public address to Allowed origins. | spec §Business rules > Rules |
| BR-35 | content | Trello guide: errors with fixes for secret pasted as the token, board closed or not shared with the account, webhook address not reachable. | spec §Business rules > Rules |
| BR-36 | content | GitHub sign-in guide: create an OAuth App, not the project's GitHub App. | spec §Business rules > Rules |
| BR-37 | content | Each of the five sign-in guides: people also need a verified email at the provider and an invitation. | spec §Business rules > Rules |
| BR-38 | content | Both Claude Code guides: the API address is optional and must be public `https`. | spec §Business rules > Rules |
| BR-39 | content | Codex sign-in file guide: a file without a refresh token is saved but its runs fail at start. Both Codex guides: names which models need an API key. | spec §Business rules > Rules |
| BR-40 | content | OpenCode credentials file guide: the file takes a ChatGPT sign-in or API keys for OpenAI, Anthropic and OpenRouter. OpenCode endpoint guide: the endpoint must be OpenAI-compatible chat completions on public `https`. | spec §Business rules > Rules |
| BR-41 | content | Each of the six agent credential guides: the credential is secret and never shown again after saving. (The OpenCode no sign-in guide has no credential.) | spec §Business rules > Rules |
| BR-42 | content | Each of the seven agent guides: says how that choice is billed (the OpenCode no sign-in guide: free models, no credential). | spec §Business rules > Rules |
| BR-43 | happy path | When a connector has two methods (GitHub, GitLab), changing the selected method radio changes which guide the button opens. | spec §Business rules > Rules |
| BR-44 | happy path | When the credential choice on an agent form is changed (on add, or while replacing), the guide changes; changing back restores it. | spec §Business rules > Rules |
| BR-45 | edge | When OpenCode has no credential choice selected, the button opens the no sign-in guide (use without signing in; it says to select a choice to see its guide). | spec §Business rules > Rules |
| BR-46 | content | When a choice's guide is opened, it has only that choice's steps, fields, permissions and errors, and none of the other choice's setup (for example, the token guide has no App creation steps). | spec §Business rules > Rules |
| BR-47 | content | Every guide with a value to paste or upload: per value, the exact command or page, what to copy, whether it is shown once, and what to do if it is not there. | spec §Business rules > Rules |
| BR-48 | content | A3: install `npm install -g @openai/codex`; sign in into a folder only for Agent Desk with file storage: `mkdir -p ~/.codex-agentdesk && CODEX_HOME=~/.codex-agentdesk codex -c 'cli_auth_credentials_store="file"' login` (PowerShell equivalent for Windows); `--device-auth` on a machine with no browser (turn on device code login in ChatGPT settings first). | spec §Business rules > Rules |
| BR-49 | content | A3: the file to paste is `~/.codex-agentdesk/auth.json` (Windows `%USERPROFILE%\.codex-agentdesk\auth.json`), with a command per OS to show it; do not paste the one in `.codex`. | spec §Business rules > Rules |
| BR-50 | content | A3: file missing: rerun the BR-48 command and check with `CODEX_HOME=~/.codex-agentdesk codex login status` (PowerShell form too). No config.toml edit, no plain `codex logout`. | spec §Business rules > Rules |
| BR-51 | content | A3: paste the whole file; it must be a ChatGPT sign-in (tokens with refresh_token); a file from API-key sign-in does not work: use the API key choice. | spec §Business rules > Rules |
| BR-52 | content | A3, A5: do not use or copy that same ChatGPT sign-in anywhere else; its token changes on refresh and one copy stops working. | spec §Business rules > Rules |
| BR-53 | content | A5: install OpenCode v2: `curl -fsSL https://opencode.ai/v2/install \| bash`, or `npm install -g @opencode/cli`; Windows: the zip download; the old `opencode-ai` package cannot export. | spec §Business rules > Rules |
| BR-54 | content | A5: every command uses `XDG_DATA_HOME=~/.opencode-agentdesk` and `--standalone` (PowerShell: `$env:XDG_DATA_HOME`): `... opencode auth login --standalone openai` choosing "Codex browser (legacy)" or "Codex device code (legacy)" (not "Sign in with ChatGPT"); keys: `... opencode auth login --standalone <openai\|anthropic\|openrouter> --method key`. | spec §Business rules > Rules |
| BR-55 | content | A5: `XDG_DATA_HOME=~/.opencode-agentdesk opencode auth export --standalone openai > credentials.json` (or anthropic, openrouter); without a provider name for several (the folder holds only the logins made for Agent Desk); one active login per provider; paste the whole file (starts with `[`), then delete it. | spec §Business rules > Rules |
| BR-56 | content | A5: export fails: unknown command = old version; `[]` = not signed in in that folder, check `XDG_DATA_HOME=~/.opencode-agentdesk opencode auth list --standalone` and that every command had the folder; there is no auth.json to copy. | spec §Business rules > Rules |
| BR-57 | content | A1: `claude setup-token`, approve in the browser, copy the printed token (shown once, not saved, one year, Pro/Max/Ultra/Team/Enterprise); what to do if the command is missing (install or update Claude Code). | spec §Business rules > Rules |
| BR-58 | content | A2, A4, A5, A6: where each API key is created: Anthropic Console API keys, platform.openai.com/api-keys, OpenRouter keys page, and for A6 the endpoint's operator, plus where the endpoint address and model id come from. | spec §Business rules > Rules |
| BR-59 | content | G1, G2: the GitHub page for each of App ID, slug, private key, Client ID, client secret; and for the token. | spec §Business rules > Rules |
| BR-60 | content | G3, G4: the GitLab page for each token type and for the webhook signing token. | spec §Business rules > Rules |
| BR-61 | content | G5: site address from the browser bar, account email, API token page at id.atlassian.com. | spec §Business rules > Rules |
| BR-62 | content | G6: Trello app page for API key and secret; "Create token on Trello" for the token. | spec §Business rules > Rules |
| BR-63 | content | L1-L5: the provider console path for each field (GitHub OAuth App; GitLab application and address; Google OAuth client; Keycloak address, realm, client ID, Credentials tab secret; OIDC issuer from the provider's discovery address, client ID, secret). | spec §Business rules > Rules |
| BR-64 | content | Connector guides: where the webhook secret comes from (Generate in Configure webhook; GitLab: generated in GitLab). | spec §Business rules > Rules |

### Test cases

#### BR-1: Guide line on Add connection

| Case | Type | Env | Given | Steps | Expected |
| --- | --- | --- | --- | --- | --- |
| TC-1.1 | positive | mock | Project Admin on the Connections screen (`/o/$org/p/$project/desk/connections`), mocked providers with distinct guide text per choice | 1. Press Add connection 2. Pick GitHub | The method choice step has GitHub App selected and shows, directly under the method cards, "Not sure what to set up at GitHub?" with a "Read the setup guide" button |
| TC-1.2 | positive | mock | Project Admin on the Connections screen (`/o/$org/p/$project/desk/connections`), mocked providers with distinct guide text per choice; on the GitHub method choice step with GitHub App selected | 1. Continue to the fields step | The top of the GitHub App fields step shows "Not sure what to set up at GitHub?" with a "Read the setup guide" button |
| TC-1.3 | positive | mock | Project Admin on the Connections screen (`/o/$org/p/$project/desk/connections`), mocked providers with distinct guide text per choice | 1. Press Add connection 2. Pick GitLab 3. Read the pane 4. Continue to the fields step | Both the method choice step and the fields step show "Not sure what to set up at GitLab?" with a "Read the setup guide" button |
| TC-1.4 | positive | mock | Project Admin on the Connections screen (`/o/$org/p/$project/desk/connections`), mocked providers with distinct guide text per choice | 1. Press Add connection 2. Pick Jira | The Jira pane shows "Not sure what to set up at Jira?" with a "Read the setup guide" button |
| TC-1.5 | positive | mock | Project Admin on the Connections screen (`/o/$org/p/$project/desk/connections`), mocked providers with distinct guide text per choice | 1. Press Add connection 2. Pick Trello | The Trello pane shows "Not sure what to set up at Trello?" with a "Read the setup guide" button |
| TC-1.6 | negative | mock | Project Admin on the Connections screen (`/o/$org/p/$project/desk/connections`), mocked providers with distinct guide text per choice | 1. Press Add connection 2. Read the plugin picker before picking a provider | No "Not sure what to set up at" line and no "Read the setup guide" button |
| TC-1.7 | negative | mock | Project Admin on the Connections screen (`/o/$org/p/$project/desk/connections`), mocked providers with distinct guide text per choice; the redirect of a GitHub App connection is held so that the waiting step stays up | 1. Press Add connection 2. Pick GitHub 3. Continue to the fields step 4. Fill the fields 5. Press the control that starts the connection | The waiting step shows no guide line and no "Read the setup guide" button |

#### BR-2: Guide line on Reconnect

| Case | Type | Env | Given | Steps | Expected |
| --- | --- | --- | --- | --- | --- |
| TC-2.1 | positive | mock | Project Admin on the Connections screen (`/o/$org/p/$project/desk/connections`), mocked providers with distinct guide text per choice; a GitHub connection saved with the Personal access token method (not the default method) | 1. Press Reconnect on the GitHub connection 2. Press "Read the setup guide" | The pane shows "Not sure what to set up at GitHub?" with a "Read the setup guide" button; the dialog shows the guide of Personal access token, titled "GitHub setup guide: Personal access token" |
| TC-2.2 | positive | mock | Project Admin on the Connections screen (`/o/$org/p/$project/desk/connections`), mocked providers with distinct guide text per choice; a GitLab connection saved with the Personal access token method (not the default method) | 1. Press Reconnect on the GitLab connection 2. Press "Read the setup guide" | The pane shows "Not sure what to set up at GitLab?" with a "Read the setup guide" button; the dialog shows the guide of Personal access token, titled "GitLab setup guide: Personal access token" |
| TC-2.3 | positive | mock | Project Admin on the Connections screen (`/o/$org/p/$project/desk/connections`), mocked providers with distinct guide text per choice; a Jira connection saved with the API token method | 1. Press Reconnect on the Jira connection 2. Press "Read the setup guide" | The pane shows "Not sure what to set up at Jira?" with a "Read the setup guide" button; the dialog shows the guide of API token, titled "Jira setup guide" |
| TC-2.4 | positive | mock | Project Admin on the Connections screen (`/o/$org/p/$project/desk/connections`), mocked providers with distinct guide text per choice; a Trello connection saved with the API key and token method | 1. Press Reconnect on the Trello connection 2. Press "Read the setup guide" | The pane shows "Not sure what to set up at Trello?" with a "Read the setup guide" button; the dialog shows the guide of API key and token, titled "Trello setup guide" |

#### BR-3: Dialog shows the selected guide

| Case | Type | Env | Given | Steps | Expected |
| --- | --- | --- | --- | --- | --- |
| TC-3.1 | positive | mock | Project Admin on the Connections screen (`/o/$org/p/$project/desk/connections`), mocked providers with distinct guide text per choice; GitHub method choice step, GitHub App selected | 1. Press "Read the setup guide" | A dialog titled "GitHub setup guide: GitHub App" opens with that guide of the GitHub App choice, with a "Close" button |
| TC-3.2 | positive | mock | Project Admin on the Connections screen (`/o/$org/p/$project/desk/connections`), mocked providers with distinct guide text per choice; GitLab method choice step, Bot account selected | 1. Press "Read the setup guide" | A dialog titled "GitLab setup guide: Bot account" opens with that guide of the Bot account choice |
| TC-3.3 | boundary | mock | Project Admin on the Connections screen (`/o/$org/p/$project/desk/connections`), mocked providers with distinct guide text per choice; Jira pane (one method only) | 1. Press "Read the setup guide" | The dialog is titled "Jira setup guide", with no choice name, and shows the Jira guide |
| TC-3.4 | positive | mock | Project Admin on the Connections screen (`/o/$org/p/$project/desk/connections`), mocked providers with distinct guide text per choice; the mocked GitHub App guide holds a heading, a list, a table, a code block and a code span | 1. Open the GitHub App guide | The heading, list, table and code show as formatted elements; no raw Markdown marks (`#`, backtick fences) are visible |

#### BR-4: Closing keeps the form

| Case | Type | Env | Given | Steps | Expected |
| --- | --- | --- | --- | --- | --- |
| TC-4.1 | state | mock | Project Admin on the Connections screen (`/o/$org/p/$project/desk/connections`), mocked providers with distinct guide text per choice; GitHub App fields step with App ID, private key, Client ID and Client secret typed | 1. Press "Read the setup guide" 2. Press "Close" in the dialog | The guide closes; the connect pane is still open on the same step; every typed value, secrets included, is unchanged; focus is on "Read the setup guide" |
| TC-4.2 | state | mock | Project Admin on the Connections screen (`/o/$org/p/$project/desk/connections`), mocked providers with distinct guide text per choice; GitHub App fields step with App ID, private key, Client ID and Client secret typed | 1. Press "Read the setup guide" 2. Press Escape | The guide closes; the connect pane is still open on the same step; every typed value, secrets included, is unchanged; focus is on "Read the setup guide" |
| TC-4.3 | state | mock | Platform admin adding a GitHub login method, with slug, Client ID and Client secret typed | 1. Press "Read the setup guide" 2. Press Escape | Only the guide closes; the login method dialog stays open with every typed value intact |
| TC-4.4 | state | mock | Project Admin on the agent add pane with Claude Code picked and a credential typed | 1. Press "Read the setup guide" 2. Press Escape | Only the guide closes; the agent pane stays open and the typed credential is intact |

#### BR-5: GitHub App callback URL

| Case | Type | Env | Given | Steps | Expected |
| --- | --- | --- | --- | --- | --- |
| TC-5.1 | positive | mock | Project Admin on the Connections screen (`/o/$org/p/$project/desk/connections`), mocked providers with distinct guide text per choice; GitHub App fields step, Client ID empty | 1. Read the pane | A "Callback URL" field shows `<public address>/api/connections/github/callback` with Copy, and the help "Add it as a Callback URL in your GitHub App if you fill in Client ID and Client secret." |
| TC-5.2 | positive | mock | Project Admin on the Connections screen (`/o/$org/p/$project/desk/connections`), mocked providers with distinct guide text per choice; GitHub App fields step | 1. Type a value in Client ID | The same `<public address>/api/connections/github/callback` with Copy is still shown |
| TC-5.3 | positive | mock | Project Admin on the Connections screen (`/o/$org/p/$project/desk/connections`), mocked providers with distinct guide text per choice; GitHub App fields step; clipboard permission granted | 1. Press Copy beside the callback URL 2. Read the clipboard | The clipboard holds exactly the `<public address>/api/connections/github/callback` text shown in the pane |
| TC-5.4 | positive | mock | Project Admin on the Connections screen (`/o/$org/p/$project/desk/connections`), mocked providers with distinct guide text per choice; a GitHub connection saved with the GitHub App method | 1. Press Reconnect on it | The fields step shows `<public address>/api/connections/github/callback` with Copy |
| TC-5.5 | negative | mock | Project Admin on the Connections screen (`/o/$org/p/$project/desk/connections`), mocked providers with distinct guide text per choice; GitHub method choice step | 1. Select Personal access token 2. Continue to the fields step | No "Callback URL" field and no callback address is shown |
| TC-5.6 | positive | local | Stack with the GitHub plugins (`PROVIDER_PLUGINS=github-code,github-board` plus the `.env.example` list) and `E2E_GITHUB_PLUGIN=1`; signed in as Project Admin; nothing is submitted to GitHub | 1. Open Connections 2. Press Add connection, pick GitHub, continue with GitHub App | "Callback URL" reads the stack's public address (no trailing slash) followed by `/api/connections/github/callback`, with Copy |

#### BR-6: Public address filled in

| Case | Type | Env | Given | Steps | Expected |
| --- | --- | --- | --- | --- | --- |
| TC-6.1 | positive | local | Stack with the GitHub plugins and `E2E_GITHUB_PLUGIN=1`; signed in as Project Admin; nothing is submitted to GitHub | 1. Open Add connection, pick GitHub 2. Select GitHub App 3. Press "Read the setup guide" | Wherever the guide refers to this deployment's address it reads the stack's public address; no `<PUBLIC_ORIGIN>` text and no `//` after the host (the Homepage URL value is that address) |
| TC-6.2 | positive | local | Stack with the GitHub plugins and `E2E_GITHUB_PLUGIN=1`; signed in as Project Admin; nothing is submitted to GitHub | 1. Open Add connection, pick GitHub 2. Select Personal access token 3. Press "Read the setup guide" | Wherever the guide refers to this deployment's address it reads the stack's public address; no `<PUBLIC_ORIGIN>` text and no `//` after the host |
| TC-6.3 | positive | local | Running stack; signed in as Project Admin; an agent with two credential types (for example Claude Code) | 1. Open the agent add pane and pick the agent 2. Select the first credential type 3. Press "Read the setup guide" | The guide has no `<PUBLIC_ORIGIN>` text; any address of this deployment in it is the stack's public address with no trailing slash |
| TC-6.4 | positive | local | Running stack; signed in as Project Admin; an agent with two credential types (for example Claude Code) | 1. Open the agent add pane and pick the agent 2. Select the second credential type 3. Press "Read the setup guide" | The guide has no `<PUBLIC_ORIGIN>` text; any address of this deployment in it is the stack's public address with no trailing slash |
| TC-6.5 | positive | local | Running stack; signed in as platform admin; a GitHub login method can be added | 1. Open the add login method form and pick GitHub 2. Press "Read the setup guide" | The redirect URL in the guide starts with the stack's public address; no `<PUBLIC_ORIGIN>` text and no `//` after the host |

#### BR-7: Login method guide

| Case | Type | Env | Given | Steps | Expected |
| --- | --- | --- | --- | --- | --- |
| TC-7.1 | positive | mock | Platform admin on the platform login methods screen, mocked login plugins with distinct guide text each | 1. Start adding a login method 2. Pick GitHub 3. Press "Read the setup guide" | The fields step shows "Not sure what to set up at GitHub?" with a "Read the setup guide" button; the dialog is titled "GitHub setup guide" and shows the GitHub sign-in guide |
| TC-7.2 | positive | mock | Platform admin on the platform login methods screen, mocked login plugins with distinct guide text each | 1. Start adding a login method 2. Pick GitLab 3. Press "Read the setup guide" | The fields step shows "Not sure what to set up at GitLab?" with a "Read the setup guide" button; the dialog is titled "GitLab setup guide" and shows the GitLab sign-in guide |
| TC-7.3 | positive | mock | Platform admin on the platform login methods screen, mocked login plugins with distinct guide text each | 1. Start adding a login method 2. Pick Google 3. Press "Read the setup guide" | The fields step shows "Not sure what to set up at Google?" with a "Read the setup guide" button; the dialog is titled "Google setup guide" and shows the Google sign-in guide |
| TC-7.4 | positive | mock | Platform admin on the platform login methods screen, mocked login plugins with distinct guide text each | 1. Start adding a login method 2. Pick Keycloak 3. Press "Read the setup guide" | The fields step shows "Not sure what to set up at Keycloak?" with a "Read the setup guide" button; the dialog is titled "Keycloak setup guide" and shows the Keycloak sign-in guide |
| TC-7.5 | positive | mock | Platform admin on the platform login methods screen, mocked login plugins with distinct guide text each | 1. Start adding a login method 2. Pick OpenID Connect 3. Press "Read the setup guide" | The fields step shows "Not sure what to set up at OpenID Connect?" with a "Read the setup guide" button; the dialog is titled "OpenID Connect setup guide" and shows the OpenID Connect sign-in guide |
| TC-7.6 | positive | mock | Platform admin on the platform login methods screen, mocked login plugins with distinct guide text each; a saved GitHub login method | 1. Open it for editing 2. Press "Read the setup guide" | The edit form shows the guide line; the dialog shows the GitHub sign-in guide |
| TC-7.7 | state | mock | Platform admin on the platform login methods screen, mocked login plugins with distinct guide text each | 1. Start adding a login method, pick GitHub, open and close the guide 2. Go back and pick GitLab 3. Press "Read the setup guide" | The dialog is titled "GitLab setup guide" and shows the GitLab guide, not the GitHub one |
| TC-7.8 | negative | mock | Platform admin on the platform login methods screen, mocked login plugins with distinct guide text each | 1. Start adding a login method 2. Read the pick step | No guide line and no "Read the setup guide" button before a method is picked |

#### BR-8: Redirect URL matches the form

| Case | Type | Env | Given | Steps | Expected |
| --- | --- | --- | --- | --- | --- |
| TC-8.1 | positive | mock | Platform admin on the platform login methods screen, mocked login plugins with distinct guide text each | 1. Start adding a GitHub login method 2. Type `acme-sso` as the slug 3. Note the redirect URL the form shows 4. Press "Read the setup guide" | The guide's redirect URL is character for character the one on the form, containing `acme-sso`; no `<slug>` text |
| TC-8.2 | boundary | mock | Platform admin on the platform login methods screen, mocked login plugins with distinct guide text each | 1. Start adding a GitHub login method 2. Leave the slug empty 3. Note the redirect URL the form shows 4. Press "Read the setup guide" | The guide's redirect URL equals the one on the form (built with the method id); no `<slug>` text and no empty path segment |
| TC-8.3 | state | mock | Platform admin on the platform login methods screen, mocked login plugins with distinct guide text each | 1. Start adding a GitHub login method and type slug `first` 2. Open and close the guide 3. Change the slug to `second` 4. Open the guide again | The guide's redirect URL now contains `second`, matching the form |
| TC-8.4 | positive | mock | Platform admin on the platform login methods screen, mocked login plugins with distinct guide text each; a saved GitHub login method with its own redirect URL | 1. Open it for editing 2. Note the redirect URL the form shows 3. Press "Read the setup guide" | The guide's redirect URL equals the saved URL shown on the form |

#### BR-9: First-run guide

| Case | Type | Env | Given | Steps | Expected |
| --- | --- | --- | --- | --- | --- |
| TC-9.1 | positive | mock | First-run setup with no login method yet, mocked; the person holds the setup code | 1. Open first-run setup and enter the setup code 2. Pick GitHub 3. Press "Read the setup guide" | The first login method form shows "Not sure what to set up at GitHub?" with a "Read the setup guide" button; the dialog shows the GitHub sign-in guide |
| TC-9.2 | state | mock | First-run setup with no login method yet, mocked; the person holds the setup code; code entered, GitHub picked, Client ID and Client secret typed | 1. Press "Read the setup guide" 2. Press "Close" | The first-run form is still shown with the typed values intact |

#### BR-10: Agent guide follows the choice

| Case | Type | Env | Given | Steps | Expected |
| --- | --- | --- | --- | --- | --- |
| TC-10.1 | positive | mock | Project Admin, mocked agents with distinct guide text per credential type; agent add pane | 1. Pick Claude Code 2. Select Subscription token in the Authentication control 3. Press "Read the setup guide" | A dialog titled "Claude Code setup guide: Subscription token" opens with that guide |
| TC-10.2 | positive | mock | Project Admin, mocked agents with distinct guide text per credential type; agent add pane | 1. Pick Claude Code 2. Select API key in the Authentication control 3. Press "Read the setup guide" | A dialog titled "Claude Code setup guide: API key" opens with that guide |
| TC-10.3 | positive | mock | Project Admin, mocked agents with distinct guide text per credential type; agent add pane | 1. Pick OpenAI Codex 2. Select Sign-in file in the Authentication control 3. Press "Read the setup guide" | A dialog titled "OpenAI Codex setup guide: Sign-in file (auth.json)" opens with that guide |
| TC-10.4 | positive | mock | Project Admin, mocked agents with distinct guide text per credential type; agent add pane | 1. Pick OpenAI Codex 2. Select API key in the Authentication control 3. Press "Read the setup guide" | A dialog titled "OpenAI Codex setup guide: API key" opens with that guide |
| TC-10.5 | positive | mock | Project Admin, mocked agents with distinct guide text per credential type; agent add pane | 1. Pick OpenCode 2. Select Credentials file in the Authentication control 3. Press "Read the setup guide" | A dialog titled "OpenCode setup guide: Credentials file" opens with that guide |
| TC-10.6 | positive | mock | Project Admin, mocked agents with distinct guide text per credential type; agent add pane | 1. Pick OpenCode 2. Select API endpoint and key in the Authentication control 3. Press "Read the setup guide" | A dialog titled "OpenCode setup guide: API endpoint and key" opens with that guide |
| TC-10.7 | positive | mock | Project Admin, mocked agents with distinct guide text per credential type; a saved OpenAI Codex API key credential (not the first type) | 1. Open the agent for editing 2. Press "Read the setup guide" | A dialog titled "OpenAI Codex setup guide: API key" opens with that guide |
| TC-10.8 | positive | mock | Read-only member (`agent:read` without `agent:update`), mocked agents with distinct guide text per credential type; a saved Claude Code API key credential | 1. Open the agent in view 2. Press "Read the setup guide" | A dialog titled "Claude Code setup guide: API key" opens with that guide |
| TC-10.9 | positive | mock | Read-only member (`agent:read` without `agent:update`), mocked agents with distinct guide text per credential type; a saved OpenAI Codex API key credential | 1. Open the agent in view 2. Press "Read the setup guide" | A dialog titled "OpenAI Codex setup guide: API key" opens with that guide |
| TC-10.10 | positive | mock | Read-only member (`agent:read` without `agent:update`), mocked agents with distinct guide text per credential type; a saved OpenCode API endpoint and key credential | 1. Open the agent in view 2. Press "Read the setup guide" | A dialog titled "OpenCode setup guide: API endpoint and key" opens with that guide |
| TC-10.11 | positive | mock | Project Admin, mocked agents with distinct guide text per credential type; project setup, agent step | 1. Pick Claude Code 2. Select API key under "Credential type" 3. Press "Read the setup guide" | The line "Not sure what to set up at Claude Code?" with a "Read the setup guide" button is directly under "Credential type"; A dialog titled "Claude Code setup guide: API key" opens with that guide |
| TC-10.12 | negative | mock | Project Admin, mocked agents with distinct guide text per credential type; agent add pane | 1. Read the pane before picking a provider | No guide line and no "Read the setup guide" button |
| TC-10.13 | positive | local | Running stack; signed in as Project Admin; the Claude Code agent is available | 1. Open the agent add pane and pick Claude Code 2. Select Subscription token 3. Press "Read the setup guide" | A dialog titled "Claude Code setup guide: Subscription token" opens with that guide, served by the running API |
| TC-10.14 | positive | local | Running stack; signed in as Project Admin; the Claude Code agent is available | 1. Open the agent add pane and pick Claude Code 2. Select API key 3. Press "Read the setup guide" | A dialog titled "Claude Code setup guide: API key" opens with that guide, served by the running API |

#### BR-11: No guide, no button

| Case | Type | Env | Given | Steps | Expected |
| --- | --- | --- | --- | --- | --- |
| TC-11.1 | negative | mock | Project Admin on the Connections screen (`/o/$org/p/$project/desk/connections`), mocked providers with distinct guide text per choice; Mocked scenario with a plugin that has no guide | 1. Press Add connection and pick that provider 2. Continue to the fields step | Neither step shows the guide line or "Read the setup guide" |
| TC-11.2 | negative | mock | Project Admin, mocked agents with distinct guide text per credential type; Mocked scenario with a plugin that has no guide | 1. Open the agent add pane and pick that agent | No guide line and no button |
| TC-11.3 | negative | mock | Platform admin; Mocked scenario with a plugin that has no guide | 1. Start adding a login method and pick that method | No guide line and no button; the rest of the form is shown |
| TC-11.4 | negative | mock | Project Admin on the project setup agent step; Mocked scenario with a plugin that has no guide | 1. Pick that agent | No guide line and no button |
| TC-11.5 | boundary | mock | Project Admin, mocked agents with distinct guide text per credential type; an agent where one credential type has a guide and the other has none | 1. Open the agent add pane and pick it 2. Select the type that has no guide | The line and button disappear; the other type's guide is not offered |
| TC-11.6 | boundary | mock | Project Admin on the Connections screen (`/o/$org/p/$project/desk/connections`), mocked providers with distinct guide text per choice; a connector where one method has a guide and the other has none | 1. Press Add connection and pick it 2. Select the method that has no guide | No line and no button; the other method's guide is not offered |

#### BR-12: Typed values never shown

| Case | Type | Env | Given | Steps | Expected |
| --- | --- | --- | --- | --- | --- |
| TC-12.1 | negative | mock | Project Admin on the Connections screen (`/o/$org/p/$project/desk/connections`), mocked providers with distinct guide text per choice; GitHub App fields step | 1. Type `TYPED-APPID-751`, `typed-slug-751`, `TYPED-KEY-751`, `TYPED-CLIENT-751` and `TYPED-SECRET-751` into the fields 2. Press "Read the setup guide" 3. Read the whole guide | The guide dialog contains none of the typed strings |
| TC-12.2 | negative | mock | Project Admin, mocked agents with distinct guide text per credential type; agent add pane, Claude Code | 1. Type `TYPED-CREDENTIAL-751` as the credential 2. Press "Read the setup guide" 3. Read the whole guide | The guide dialog contains none of the typed strings |
| TC-12.3 | negative | mock | Platform admin adding a GitHub login method | 1. Type `TYPED-LOGIN-ID-751` as Client ID and `TYPED-LOGIN-SECRET-751` as Client secret 2. Press "Read the setup guide" 3. Read the whole guide | The guide dialog contains none of the typed strings |
| TC-12.4 | negative | mock | Project Admin on the project setup agent step, Claude Code picked | 1. Type `TYPED-SETUP-CREDENTIAL-751` as the credential 2. Press "Read the setup guide" 3. Read the whole guide | The guide dialog contains none of the typed strings |

#### BR-13: Required guide items

Not e2e: guide content; proved by unit tests and PR review (spec ## Testing).

#### BR-14: No operator details

Not e2e: guide content; proved by unit tests and PR review (spec ## Testing).

#### BR-15: Links open in a new tab

| Case | Type | Env | Given | Steps | Expected |
| --- | --- | --- | --- | --- | --- |
| TC-15.1 | positive | mock | Project Admin on the Connections screen (`/o/$org/p/$project/desk/connections`), mocked providers with distinct guide text per choice; the mocked GitHub App guide holds an `https` link | 1. Open the GitHub App guide 2. Inspect the link without following it | The link has the full `https` address and is set to open in a new tab (`noopener`); the dialog and the form stay as they are |
| TC-15.2 | positive | mock | Platform admin; the mocked GitHub sign-in guide holds an `https` link | 1. Open the GitHub sign-in guide from the login method form 2. Inspect the link without following it | The link has the full `https` address and is set to open in a new tab (`noopener`) |

#### BR-16: GitLab group token help

Not e2e: static manifest text shown by field help and note rendering that is already covered; proved by plugin contract tests (spec ## Testing).

#### BR-18: Guide load failure

Not e2e: a chunk-load failure; proved by a component test (spec ## Testing).

#### BR-19: Members: read note

Not e2e: static manifest text shown by field help and note rendering that is already covered; proved by plugin contract tests (spec ## Testing).

#### BR-20: Matches provider docs

Not e2e: checking against the provider docs needs the internet; proved by a per-guide unit test and PR review (spec ## Testing).

#### BR-21: Read-only view

| Case | Type | Env | Given | Steps | Expected |
| --- | --- | --- | --- | --- | --- |
| TC-21.1 | permission | mock | Person whose access holds `agent:read` but not `agent:update`; a saved Claude Code API key credential | 1. Open the agent in view | The fields are disabled, and "Read the setup guide", placed after them, is enabled |
| TC-21.2 | permission | mock | Person whose access holds `agent:read` but not `agent:update`; a saved Claude Code API key credential; agent view open | 1. Press "Read the setup guide" 2. Press "Close" | The dialog titled "Claude Code setup guide: API key" opens and closes; the view is unchanged and nothing has become editable |
| TC-21.3 | permission | mock | Built-in Viewer (no `agent:read`) | 1. Open the Connections screen | No agent form, no guide line and no "Read the setup guide" for agents |

#### BR-22: Webhook sentence

Not e2e: static manifest text shown by field help and note rendering that is already covered; proved by plugin contract tests (spec ## Testing).

#### BR-23: Guide content

Not e2e: written guide content; proved by plugin contract tests and PR review (spec ## Testing).

#### BR-24: Guide content

Not e2e: written guide content; proved by plugin contract tests and PR review (spec ## Testing).

#### BR-25: Guide content

Not e2e: written guide content; proved by plugin contract tests and PR review (spec ## Testing).

#### BR-26: Guide content

Not e2e: written guide content; proved by plugin contract tests and PR review (spec ## Testing).

#### BR-27: Guide content

Not e2e: written guide content; proved by plugin contract tests and PR review (spec ## Testing).

#### BR-28: Guide content

Not e2e: written guide content; proved by plugin contract tests and PR review (spec ## Testing).

#### BR-29: Guide content

Not e2e: written guide content; proved by plugin contract tests and PR review (spec ## Testing).

#### BR-30: Guide content

Not e2e: written guide content; proved by plugin contract tests and PR review (spec ## Testing).

#### BR-31: Guide content

Not e2e: written guide content; proved by plugin contract tests and PR review (spec ## Testing).

#### BR-32: Guide content

Not e2e: written guide content; proved by plugin contract tests and PR review (spec ## Testing).

#### BR-33: Guide content

Not e2e: written guide content; proved by plugin contract tests and PR review (spec ## Testing).

#### BR-34: Guide content

Not e2e: written guide content; proved by plugin contract tests and PR review (spec ## Testing).

#### BR-35: Guide content

Not e2e: written guide content; proved by plugin contract tests and PR review (spec ## Testing).

#### BR-36: Guide content

Not e2e: written guide content; proved by plugin contract tests and PR review (spec ## Testing).

#### BR-37: Guide content

Not e2e: written guide content; proved by plugin contract tests and PR review (spec ## Testing).

#### BR-38: Guide content

Not e2e: written guide content; proved by plugin contract tests and PR review (spec ## Testing).

#### BR-39: Guide content

Not e2e: written guide content; proved by plugin contract tests and PR review (spec ## Testing).

#### BR-40: Guide content

Not e2e: written guide content; proved by plugin contract tests and PR review (spec ## Testing).

#### BR-41: Guide content

Not e2e: written guide content; proved by plugin contract tests and PR review (spec ## Testing).

#### BR-42: Guide content

Not e2e: written guide content; proved by plugin contract tests and PR review (spec ## Testing).

#### BR-43: Method radio changes the guide

| Case | Type | Env | Given | Steps | Expected |
| --- | --- | --- | --- | --- | --- |
| TC-43.1 | state | mock | Project Admin on the Connections screen (`/o/$org/p/$project/desk/connections`), mocked providers with distinct guide text per choice; GitHub method choice step, GitHub App selected | 1. Open and close the guide 2. Select the Personal access token radio 3. Press "Read the setup guide" | The dialog is titled "GitHub setup guide: Personal access token" and shows that guide, not the GitHub App one |
| TC-43.2 | state | mock | Project Admin on the Connections screen (`/o/$org/p/$project/desk/connections`), mocked providers with distinct guide text per choice; GitHub method choice step, Personal access token selected | 1. Select the GitHub App radio again 2. Press "Read the setup guide" | The dialog is titled "GitHub setup guide: GitHub App" and shows the GitHub App guide |
| TC-43.3 | state | mock | Project Admin on the Connections screen (`/o/$org/p/$project/desk/connections`), mocked providers with distinct guide text per choice; GitLab method choice step, Bot account selected | 1. Open and close the guide 2. Select the Personal access token radio 3. Press "Read the setup guide" | The dialog is titled "GitLab setup guide: Personal access token" and shows that guide, not the Bot account one |
| TC-43.4 | state | mock | Project Admin on the Connections screen (`/o/$org/p/$project/desk/connections`), mocked providers with distinct guide text per choice; GitLab method choice step, Personal access token selected | 1. Select the Bot account radio again 2. Press "Read the setup guide" | The dialog is titled "GitLab setup guide: Bot account" and shows the Bot account guide |

#### BR-44: Credential choice changes the guide

| Case | Type | Env | Given | Steps | Expected |
| --- | --- | --- | --- | --- | --- |
| TC-44.1 | state | mock | Project Admin, mocked agents with distinct guide text per credential type; agent add pane, Claude Code with Subscription token selected | 1. Select API key 2. Open the guide, then close it 3. Select Subscription token again 4. Open the guide | The first dialog is titled "Claude Code setup guide: API key", the second "Claude Code setup guide: Subscription token", each with that type's text |
| TC-44.2 | state | mock | Project Admin, mocked agents with distinct guide text per credential type; agent add pane, OpenAI Codex with Sign-in file selected | 1. Select API key 2. Open the guide, then close it 3. Select Sign-in file again 4. Open the guide | The first dialog is titled "OpenAI Codex setup guide: API key", the second "OpenAI Codex setup guide: Sign-in file (auth.json)", each with that type's text |
| TC-44.3 | state | mock | Project Admin, mocked agents with distinct guide text per credential type; agent add pane, OpenCode with Credentials file selected | 1. Select API endpoint and key 2. Open the guide, then close it 3. Select Credentials file again 4. Open the guide | The first dialog is titled "OpenCode setup guide: API endpoint and key", the second "OpenCode setup guide: Credentials file", each with that type's text |
| TC-44.4 | state | mock | Project Admin, mocked agents with distinct guide text per credential type; a saved Claude Code subscription token, open for editing | 1. Press Replace 2. Select API key 3. Open the guide, then close it 4. Press Cancel 5. Open the guide | The first dialog is the API key guide; after Cancel it is the Subscription token guide again |
| TC-44.5 | state | mock | Project Admin, mocked agents with distinct guide text per credential type; project setup agent step, Claude Code with Subscription token | 1. Select API key under "Credential type" 2. Open the guide, then close it 3. Select Subscription token 4. Open the guide | The first dialog is the API key guide, the second the Subscription token guide |

#### BR-45: OpenCode no sign-in guide

| Case | Type | Env | Given | Steps | Expected |
| --- | --- | --- | --- | --- | --- |
| TC-45.1 | positive | mock | Project Admin, mocked agents with distinct guide text per credential type; agent add pane | 1. Pick OpenCode 2. Select no credential type 3. Press "Read the setup guide" | A dialog titled "OpenCode setup guide: No sign-in" opens; the guide is about using OpenCode without signing in and says to select a choice to see its guide |
| TC-45.2 | positive | mock | Project Admin, mocked agents with distinct guide text per credential type; project setup agent step | 1. Pick OpenCode 2. Select no credential type 3. Press "Read the setup guide" | A dialog titled "OpenCode setup guide: No sign-in" opens; the guide is about using OpenCode without signing in and says to select a choice to see its guide |
| TC-45.3 | state | mock | Project Admin, mocked agents with distinct guide text per credential type; agent add pane, OpenCode with a credential type selected | 1. Change the provider to Claude Code 2. Change the provider back to OpenCode 3. Press "Read the setup guide" | A dialog titled "OpenCode setup guide: No sign-in" opens; the guide is about using OpenCode without signing in and says to select a choice to see its guide |
| TC-45.4 | negative | mock | Project Admin, mocked agents with distinct guide text per credential type; agent add pane, OpenCode | 1. Select Credentials file 2. Press "Read the setup guide" | The dialog is titled "OpenCode setup guide: Credentials file", not the no sign-in guide |

#### BR-46: Only its own setup

Not e2e: guide content; proved by unit tests (spec ## Testing).

#### BR-47: Guide content

Not e2e: written guide content; commands are not run in tests; proved by plugin contract tests, with research and PR review (spec ## Testing).

#### BR-48: Guide content

Not e2e: written guide content; commands are not run in tests; proved by plugin contract tests, with research and PR review (spec ## Testing).

#### BR-49: Guide content

Not e2e: written guide content; commands are not run in tests; proved by plugin contract tests, with research and PR review (spec ## Testing).

#### BR-50: Guide content

Not e2e: written guide content; commands are not run in tests; proved by plugin contract tests, with research and PR review (spec ## Testing).

#### BR-51: Guide content

Not e2e: written guide content; commands are not run in tests; proved by plugin contract tests, with research and PR review (spec ## Testing).

#### BR-52: Guide content

Not e2e: written guide content; commands are not run in tests; proved by plugin contract tests, with research and PR review (spec ## Testing).

#### BR-53: Guide content

Not e2e: written guide content; commands are not run in tests; proved by plugin contract tests, with research and PR review (spec ## Testing).

#### BR-54: Guide content

Not e2e: written guide content; commands are not run in tests; proved by plugin contract tests, with research and PR review (spec ## Testing).

#### BR-55: Guide content

Not e2e: written guide content; commands are not run in tests; proved by plugin contract tests, with research and PR review (spec ## Testing).

#### BR-56: Guide content

Not e2e: written guide content; commands are not run in tests; proved by plugin contract tests, with research and PR review (spec ## Testing).

#### BR-57: Guide content

Not e2e: written guide content; commands are not run in tests; proved by plugin contract tests, with research and PR review (spec ## Testing).

#### BR-58: Guide content

Not e2e: written guide content; commands are not run in tests; proved by plugin contract tests, with research and PR review (spec ## Testing).

#### BR-59: Guide content

Not e2e: written guide content; commands are not run in tests; proved by plugin contract tests, with research and PR review (spec ## Testing).

#### BR-60: Guide content

Not e2e: written guide content; commands are not run in tests; proved by plugin contract tests, with research and PR review (spec ## Testing).

#### BR-61: Guide content

Not e2e: written guide content; commands are not run in tests; proved by plugin contract tests, with research and PR review (spec ## Testing).

#### BR-62: Guide content

Not e2e: written guide content; commands are not run in tests; proved by plugin contract tests, with research and PR review (spec ## Testing).

#### BR-63: Guide content

Not e2e: written guide content; commands are not run in tests; proved by plugin contract tests, with research and PR review (spec ## Testing).

#### BR-64: Guide content

Not e2e: written guide content; commands are not run in tests; proved by plugin contract tests, with research and PR review (spec ## Testing).

### Open questions

- Q1 (BR-1, TC-1.7; BR-7, TC-7.1 to TC-7.7; BR-9, TC-9.1; BR-10, TC-10.7 to TC-10.10): no source states the labels of the controls that start a connection, add, edit or view a login method or an agent, or enter the setup code, nor the routes of the platform login methods and first-run screens. Until answered, the cases name these controls by purpose.
- Q2 (BR-6, TC-6.1 to TC-6.5): the rule requires no trailing slash, but a local stack cannot be given a `PUBLIC_ORIGIN` with one during a run. Until answered, the cases assert only that the shown address has none; stripping is proved by the `packages/core` unit test (spec ## Testing).
- Q3 (BR-6, TC-6.3 to TC-6.5): no source says that the local stack offers a GitHub login method and the Claude Code agent, or that agent guides contain the deployment address. Until answered, the agent cases assert that no `<PUBLIC_ORIGIN>` text is shown and that any deployment address has no trailing slash.
- Q4 (BR-8, TC-8.1 to TC-8.4): no source states the format of the redirect URL or the method id of each login method. Until answered, the cases assert that the guide's URL equals the one on the form.
