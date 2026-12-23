# Broker support for all plugins design

Status: draft, not yet confirmed by the human. Sensitive paths: run Job/runner (runner image, `gh` wrapper, entrypoint), secrets/tokens (broker route matching, pod access of every plugin, grants, sign-in files), CI (the `images` job and the release workflow; these PRs wait for a human).
Source: text (owner requirement, 2026-12-23). Related: issues #595, #605, #634; ADR 0105, ADR 0107; the credential broker spec of 2026-12-20.

Read against `origin/main` at `80678360`.

## Summary

With the credential broker on, a run pod holds only placeholders, and the broker adds the real credential to the requests a plugin declares.
Today that declaration is wrong or missing for most plugins: no agent CLI gets its key, `gh` and `glab` cannot read or create a ticket or change request, and a Jira run has no access at all.
Nothing runs the real tools through the real broker before a release, so these faults reached a live run.
This design fixes every plugin, and adds one automatic gate that runs the built images, the real tools and the real broker against fake services, and blocks merge and release.
A new plugin, credential type, route or command cannot ship without a case in that gate.

## Business rules

Draft. Not yet confirmed by the human.

### Goal

Every plugin works through the credential broker for everything a run needs from it, and this is proven automatically before an image is published. No plugin is left out or deferred. No real account is used. Nothing is run by hand.

### Actors

| Actor                  | May do                                                                                           |
| ---------------------- | ------------------------------------------------------------------------------------------------ |
| Agent in a run pod     | Use `git`, the code host CLI, `curl` and its own CLI with placeholders; never sees a real value. |
| Plugin author          | Declares pod access and the gate cases that prove it.                                            |
| CI                     | Runs the gate on every code change and before every release; blocks on any failure.              |
| Owner                  | Decides the open security choices in "Open questions".                                           |

### Rules

Surface: the commands an agent runs inside a run pod, and CI (these are the outermost surfaces the change reaches; no screen or API route changes).

| Id    | Category  | Rule                                                                                                                                                                                                                             |
| ----- | --------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| BR-1  | happy     | When a run starts with a Claude API key, a Claude subscription token, a Codex API key or an OpenCode API key, the agent CLI signs in through the broker and completes a turn.                                                      |
| BR-2  | happy     | When a run resumes in a new pod (new placeholders), the agent CLI is still signed in and completes a turn.                                                                                                                       |
| BR-3  | happy     | When a run uses a Codex or OpenCode sign-in file, the CLI works through the broker, the pod holds no real token and no refresh token, and the CLI's own refresh attempt gets an answer that keeps it working.                      |
| BR-4  | happy     | On GitHub and GitLab, `git clone`, `git fetch` and `git push` of the run's repository work.                                                                                                                                      |
| BR-5  | happy     | On GitHub, `gh issue view --comments`, `gh pr view --comments`, `gh pr diff` and `gh api repos/<repo>/...` of the run's repository work.                                                                                         |
| BR-6  | happy     | On GitHub, `gh pr create` and `gh pr edit` work, and the pull request body ends with the "Authorized by" line the runner's `gh` wrapper adds.                                                                                    |
| BR-7  | happy     | On GitHub, `gh issue comment` and `gh pr comment` post the comment, and the run reports the comment id.                                                                                                                          |
| BR-8  | happy     | On GitLab, `glab mr create`, `glab mr view`, `glab mr update`, `glab mr note`, `glab issue view` and `glab issue note` work on the run's project.                                                                                |
| BR-9  | happy     | On Trello, `curl` reads the run's card, its comments and its board, and posts a comment on the card.                                                                                                                             |
| BR-10 | happy     | On Jira, `curl` reads the run's issue and its comments, and posts a comment on the issue.                                                                                                                                        |
| BR-11 | happy     | A public read on a declared host outside the run's repository (another repository's release, an approved plugin store) works without a credential.                                                                               |
| BR-12 | security  | A request for another repository, project, card or issue on the same host leaves without the credential, also when the real token would be accepted for it.                                                                      |
| BR-13 | security  | No real value appears in the pod's environment, files or output, or in the broker's log.                                                                                                                                         |
| BR-14 | security  | A login plugin gives a run pod nothing: no variable, no route, no file.                                                                                                                                                          |
| BR-15 | gate      | CI fails when a shipped plugin has no gate spec, a part or credential type has no case, a required capability has no command, a declared route is never used, a fake host gets a request it does not know, or a credential-needing request arrives without its credential. |
| BR-16 | gate      | When the gate fails on a release, no image of that release is published.                                                                                                                                                         |

### Not observable

- Which route matched and which credential was swapped: internal. Effect covered by BR-1 to BR-12.
- The route coverage check and the unknown-request record: CI detail. Effect covered by BR-15.

### States

No state change.

### Limits and validation

- `PodAccessSchema` gains `vars` (at most 8; name as today's env names; value printable, at most 512 characters) and `help` (plain text, at most 800 characters). Both hold no secret.
- A bare `/**` path keeps passing the SDK schema, and now also matches in the broker.

### Edge cases

- A request to the bare path `/` or a path with a trailing slash or a double slash never matches a route (unchanged). It leaves without a credential.
- A run with no repository, no card or no issue gets no access for that part (unchanged).
- A Jira issue key that is not in the run's board project gives no access.
- Every code connection gets the GraphQL route, also when its token is not limited to the run's repository (D1, follow-up #638).
- A request with an `Upgrade` header is refused by the broker (unchanged). An agent CLI that needs WebSocket for its API cannot work. Unproven for every CLI; the gate shows it.

### Tenancy and permission

No route, permission, role, query or screen changes. Tenant data touched: the credential of the run's own code connection, board connection and agent, copied into that run's grant as today (ADR 0107). A plugin's `podAccess` gets only the `ConnectionContext` of the run's own connection. The Jira plugin starts to put its connection's email and API token into the run's grant; they never reach the pod. The gate uses invented values only.

### Lifecycle, compatibility and side effects

- `CONTRACT_VERSION` goes to 2.9.0 (additive: `vars`, `help`). Older plugins still load.
- Runs that failed with "Not logged in" start working when this change ships. No data migration.
- GitHub and GitLab pods can reach more of their own repository's API than before (see Architecture, and D1 and D2).
- ADR 0105 and ADR 0107 are rewritten in place by the change.

### Out of scope

None stated. Login plugins need no pod access (they run in the api process); the gate still lists them and proves they give a pod nothing.

## Architecture

Draft. Not yet confirmed by the human.

### Overview

```mermaid
flowchart LR
    subgraph CI["CI: images job and release job"]
        direction LR
        subgraph Pod["runner image (built)"]
            Tools["real git, gh, glab, curl, claude, codex, opencode"]
        end
        Broker["broker (built worker image, fake mode)"]:::changed
        subgraph Fakes["fake hosts (new)"]
            F1["code hosts: git + REST + GraphQL"]:::new
            F2["boards: Trello, Jira"]:::new
            F3["model APIs: streamed, scripted"]:::new
        end
        Check["gate checker"]:::new
    end
    Specs["plugins/<id>/gate/spec.ts (one per plugin)"]:::new -->|"cases, commands, fake handlers"| Check
    Tools -->|"HTTPS_PROXY, placeholders"| Broker
    Broker -->|"real value in the declared slot, or no credential"| Fakes
    Fakes -->|"every request recorded"| Check
    Check -->|"pass or fail"| Gate["gate / ci-passed, release publish"]
    classDef new fill:#dfd,stroke:#393
    classDef changed fill:#ffd,stroke:#993
```

Parts, by layer:

- `packages/plugin-sdk`: `PodAccessSchema` gains `vars` and `help`; the test kit gains the gate spec type and its closed list of capabilities.
- `packages/core`: the matcher fix; a fast test that every declared route of every shipped plugin can match.
- `plugins/*`: fixed pod access (GitHub, GitLab, Trello), new pod access (Jira), sign-in files (Codex, OpenCode), and one gate spec each.
- `images/runner`: no change expected to `bin/gh`; changes only where the gate shows a tool ignores the proxy or the run CA.
- `scripts`: `smoke-broker.sh` stays the entry point and becomes the gate; its fake hosts and checker move to files.
- `.github/workflows`: the `images` job runs the gate; the release workflow runs it before any image is pushed.

### 1. What a run needs from each plugin

Based on code at `80678360`. "Unproven" means no test or run has shown it with the real tool; only the facts in "Verified" below were run or read line by line.

Verified:

- `pathMatches` in `packages/core/src/broker/route-match.ts` cuts `/**` to an empty string, and `normalisedSegments('')` returns null because the string does not start with `/`. So a route whose only path is `/**` never matches. `PodAccessPathTemplateSchema` accepts `/**`. Claude, Codex and OpenCode declare only `/**`.
- No workflow calls `scripts/smoke-broker.sh`. `scripts/smoke-broker.test.ts` only reads the script's text.
- The prompt template tells the agent to read the ticket and its comments with the code host's CLI, or with the board's API and "the credentials your environment gives you", and to report back on the ticket (`packages/contracts/src/schemas/prompt-templates.ts`). The skill decides the rest, so the list of commands below is what the default prompt and common skills use, not a closed list.
- The GitHub workspace token is minted for one repository with `contents`, `pull_requests` and `issues` write (`plugins/github-scm/src/code.ts`). A stored personal token is used as it is. The GitLab workspace token is always the stored token.
- Login plugins have `describe` and `profile` only and run in the api process (`packages/plugin-sdk/src/login.ts`). Nothing in `apps/worker`, `packages/core/src/kube` or `images/runner` reads a login plugin.

| Plugin | What a run needs | Works today | Missing |
| ------ | ---------------- | ----------- | ------- |
| `claude-agent`, API key | `claude` reaches `api.anthropic.com` (or the custom host) with `x-api-key`; placeholder in `ANTHROPIC_API_KEY` | No: `/**` never matches, the key is stripped, the CLI says "Not logged in" (seen in a live run) | Matcher fix. Unproven after the fix: every path the CLI calls, streaming through the scrubber, resume with a new placeholder |
| `claude-agent`, subscription token | Same host with `authorization: Bearer`; placeholder in `CLAUDE_CODE_OAUTH_TOKEN` | No: same fault | Same |
| `claude-agent`, plugin installs | `claude plugin marketplace add` and `install` from approved stores (git over HTTPS, public) | Unproven. By code, a request outside the run's repository leaves without a credential, which a public store accepts | A gate case |
| `codex-agent`, API key | `codex login --with-api-key` stores the placeholder; `codex` reaches `api.openai.com` (or the custom host) with `authorization: Bearer` | No: same fault | Matcher fix. Unproven: the CLI honours `HTTPS_PROXY` and the run CA; it does not need WebSocket; resume |
| `codex-agent`, sign-in file | `auth.json` with access, id and refresh tokens; the CLI calls the model host and the sign-in host's token endpoint | Not through the broker: the plugin returns no pod access, and the real file is written into the pod (ADR 0107, known gap) | All of #605: file template, routes for the hosts the CLI uses, answer route for its refresh, refresh in the worker |
| `opencode-agent`, API key | `opencode` reaches the custom host with `authorization: Bearer`; placeholder in `AGENTDESK_LLM_API_KEY` | No: same fault | Matcher fix. Unproven: proxy and CA support of the CLI, the exact paths under a base URL with a path, resume |
| `opencode-agent`, credentials file | `opencode auth import` of a file that may hold several providers | Not through the broker: real file in the pod | All of #605 for OpenCode: one route set per provider the file names |
| `opencode-agent`, no credential | Nothing | Yes (nothing to swap) | A gate case that the pod gets nothing |
| `github-scm`, git | `clone`, `fetch`, `push` of the run's repository, Basic auth | Yes by integration tests with real `git`; the smoke script covers it but was never run in CI | Run it in CI |
| `github-scm`, `gh` reads | `gh issue view`, `gh pr view`, `gh pr list`, `gh pr checks`, `gh repo view` (GraphQL); `gh pr diff`, `gh api repos/...` (REST) | No for GraphQL: `POST /graphql` is not declared. No for issues: only `/repos/{repo}` and `/repos/{repo}/pulls/**` are declared, so `/repos/{repo}/issues/**` gets no token | Routes; gate cases. `gh pr checks` and `gh run view` also need token permissions the mint does not ask for (D4) |
| `github-scm`, `gh` writes | `gh pr create`, `gh pr edit`, `gh pr comment`, `gh issue comment`; the wrapper's `gh pr view --json body` and `gh pr edit --body-file` | No: GraphQL, and comments are `/repos/{repo}/issues/{n}/comments` (ADR 0107 records `pr create` and `pr edit`; comments are a new finding) | Routes; gate cases; the wrapper needs no change once GraphQL has a route |
| `github-scm`, public reads | Releases and clones of other public repositories | Yes by code since #634; the smoke script has one case, not run in CI | Run it in CI |
| `gitlab-scm`, git | As GitHub, user `oauth2`, with an optional path prefix | Yes by integration tests; smoke not run in CI | Run it in CI; add a case with a path prefix |
| `gitlab-scm`, `glab` | Install of the pinned `glab`; `glab mr create/view/update/note`, `glab issue view/note`, `glab api` | No: only the project and `merge_requests/**` with GET and POST are declared. `glab mr create` also calls `/user` and branch routes; updates use PUT; issues and notes on issues are not declared. Which calls use GraphQL is unproven | Routes; gate cases; which header `glab` sends (`private-token` or `authorization`) is unproven |
| `trello-tracker` | `curl` reads the card, its actions and its board; posts a comment; key and token as query values | Yes by integration test with real `curl`; smoke covers one read, not run in CI | Run it in CI; a comment case; reads below the card (checklists, attachment list) get no token |
| `jira-tracker` | `curl` reads the issue and its comments, posts a comment; Basic auth with email and API token; the API base may be `api.atlassian.com/ex/jira/<cloudId>`, which the pod cannot guess | No: the plugin has no `podAccess`, so the pod has no credential and no variable | `podAccess`, the base address as a plain variable, a fake Jira, gate cases |
| `fake-scm` (dev only) | The fake code host and board of the local stack | Yes: local e2e runs through the broker | A gate spec that points at the local e2e, so the rule "every plugin has a spec" has no exception |
| `github-login`, `gitlab-login`, `google-login`, `keycloak-login`, `oidc-login` | Nothing in a pod: sign-in runs in the api process | Yes | A gate spec of kind `none`, and a check that a pod gets nothing from them |

### 2. Fixes per plugin

**Matcher (`packages/core/src/broker/route-match.ts`).** A template that is exactly `/**` matches every path that normalises (zero wanted segments). No other behaviour changes. Paths that do not normalise (`/`, a trailing slash, `//`, dot segments, bad escapes) still never match. Test first: the three agent plugins' real `podAccess`, compiled with `compileGrant`, must match `POST /v1/messages`.

**Agents, API key and token.** No plugin change beyond the matcher. The gate then shows what else each pinned CLI needs. Expected candidates, each fixed in the runner or the plugin only when the gate shows the fault: a CA variable the CLI reads that the entrypoint does not set; a CLI that keeps the first pod's placeholder on the run volume after a resume; a base URL with a path that produces a double slash.

**Agents, sign-in files (Codex, OpenCode).** Built as the credential broker spec of 2026-12-20 describes for step 4 and as #605 lists: an `env` entry with a template that carries the file with placeholders and no refresh token; swap routes for the hosts the CLI calls with the access token; an answer route for the CLI's token endpoint; `refreshAgentSignIn` in the worker with `SecretStore.replaceIfVersion`. This design adds nothing to that part except its gate cases (BR-3) and one risk: a CLI may parse the access token as a JWT and refuse a plain placeholder. Agent call: if the gate shows that, the template gives the CLI an unsigned token of the same shape whose claims are the stored non-secret claims and whose signature part is the placeholder; the broker still swaps only the exact placeholder string it issued (plugin: keeps the swap rule unchanged).

**GitHub (`plugins/github-scm/src/pod-access.ts`).**

- Keep the three git routes.
- `api.github.com`, both header forms: `GET /repos/{repoPath}`; `GET, POST, PATCH, PUT, DELETE` on `/repos/{repoPath}/**`. Agent call: the whole subtree of the run's own repository, not a list of sub-paths, because the minted token is already limited to that repository and to three permissions, and a list breaks silently each time `gh` uses a new sub-path (plugin: fewer silent failures; the token is the real limit).
- `POST /graphql`, declared for every GitHub connection (D1).
- No route for `/user`, `/search`, `/orgs` or other repositories.

What `/graphql` can reach: one endpoint serves every query, and the repository is named in the request body, which the broker does not read. So the broker cannot limit it to one repository. The reach is the token's own reach. A minted App token: the run's repository only, with contents, pull requests and issues, plus what anyone can read publicly. A stored personal token: everything that person can reach.

**GitLab (`plugins/gitlab-scm/src/pod-access.ts`).**

- Keep the three git routes.
- `GET {api}/user`: the token's own account. It cannot be limited to a project. Agent call: always declared, because `glab` asks for it and it shows only the bot's own profile (plugin: no project data).
- The project API of the run's project, by the width the owner picks in D2. The recommended named list: `GET` on the project itself; `GET, POST, PUT` on `merge_requests/**` and `issues/**`; `GET` on `repository/**`, `labels`, `milestones`, `pipelines/**` and `jobs/**`. Never: variables, hooks, access tokens, deploy keys and tokens, members, protected branches, runners, triggers, project settings.
- `POST {prefix}/api/graphql`, for every GitLab connection (D1). Reach: a project access token reaches its one project; a service account token reaches every project that account is a member of.
- Header: `private-token` as today. A second route with `authorization: Bearer` is added only if the gate shows `glab` sends it.

**Trello (`plugins/trello-tracker/src/pod-access.ts`).** Add `GET /1/cards/{ticketRef}/**` so checklists and the attachment list of the run's own card can be read. Agent call: read only, own card only (plugin: the prompt asks the agent to read the whole ticket). Attachment file downloads use another auth form and are not covered.

**Jira (`plugins/jira-tracker/src/pod-access.ts`, new).** The existing rule "Jira gets none" is withdrawn (owner's requirement, 2026-12-23).

- Returns null unless the run has a board path and a ticket ref, and the ref is an issue key of that board's project (the plugin's own `issueKey` check).
- Host and path prefix come from the connection's stored `apiBase`: the site host with no prefix, or `api.atlassian.com` with `/ex/jira/<cloudId>`. The prefix keeps a shared host to one site.
- Routes, API versions 2 and 3: `GET {base}/rest/api/{v}/issue/{ticketRef}`, `GET` and `POST {base}/rest/api/{v}/issue/{ticketRef}/comment`. Agent call: version 2 as well, because it takes a plain-text comment body, while version 3 needs a document object that is easy to get wrong from a shell (plugin: fewer failed comments).
- Attach: Basic, with the connection's email as the fixed username and the API token as the credential. The email goes to the grant only. The pod sends any username and the placeholder.
- `env`: `JIRA_API_TOKEN` (placeholder). `vars`: `JIRA_API_BASE` (not a secret; needed because the pod cannot derive the `api.atlassian.com` form).
- Not covered: attachments, linked issues, search, transitions. Each needs a route that cannot be tied to the one issue, or a write the owner has not asked for.
- Reach if the fence failed: the Jira token is an account token, so it reaches everything that account can. The routes are the only limit, as with Trello.

**SDK (`packages/plugin-sdk/src/pod-access.ts`).** Two additive fields, contract 2.9.0:

- `vars: { name, value }[]`: plain, non-secret values the pod needs to use the access. The host adds them as literal env values with the same name-clash check as `env`.
- `help: string`: one fixed plugin text that names the variables and one example call. The host joins the parts' texts into `AGENTDESK_ACCESS_HELP`, and the default ticket prompt names that variable. Agent call: added so the agent does not have to guess a board's API form; the owner may strike it without affecting the rest (sdk: the gate proves commands work, not that a model picks them).

**Runner (`images/runner`).** `bin/gh` is not changed: its follow-up calls work once GraphQL has a route. ADR 0107's known gap about it is removed in the GitHub PR.

### 3. The gate

**What runs.** One script, `scripts/smoke-broker.sh` (the name ADR 0107 already cites), grown from today's smoke check:

- The built worker image as the broker, in fake mode with the file grant backend, as today.
- The built runner image as the pod, with its real entrypoint, the run CA mounted and `HTTPS_PROXY` set, as today. Code and board commands run as the setup script of a setup-test pod. Agent cases run the real agent phase: the real `claude`, `codex` or `opencode` binary of the image, started by the real `commands.sh` and `prepare.sh`.
- Fake hosts under the real host names on port 443, with certificates the broker trusts by the existing dev rule (`upstreamCa`), as today.
- Grants compiled by the real `compileGrant` from each plugin's real `podAccess`, loaded from the built worker image, never from hand-written routes.
- The containers share one network with no route to the internet. A tool that needs a host no fake serves fails, and that failure is visible.
- The pinned `glab` is downloaded and checked by its sha256 before the network is closed, as today.

**The gate spec.** Each plugin owns `plugins/<id>/gate/spec.ts`, typed by the SDK test kit (`packages/plugin-sdk/src/testkit/broker-gate.ts`). It is plain data plus fake handlers:

- `kind`: `code`, `board`, `agent`, `login` or `dev`.
- `cases`: one per part and per credential type or connect method. Each case has the connection fixture (invented values), the run facts, the fake hosts it needs, and its commands.
- `commands`: a record keyed by capability. Each command is a shell line the pod runs and the text its output must hold.
- `fakes`: handlers for the hosts the plugin declares, with their fixtures.

The capabilities are a closed list in the test kit:

| Kind    | Required capabilities |
| ------- | --------------------- |
| `code`  | `clone`, `fetch`, `push`, `issue_read`, `issue_comment`, `change_read`, `change_create`, `change_edit`, `change_comment`, `public_read_elsewhere`, `other_repo_gets_no_credential` |
| `board` | `ticket_read`, `comments_read`, `comment_post`, `other_ticket_gets_no_credential` |
| `agent`, per credential type | `sign_in_and_turn`, `tool_call`, `resume_turn`; plus `plugin_install` when `runner.json` names `pluginsInstall`; plus `refresh_answered` for a sign-in file |
| `login` | none: the spec says `none`, and the checker proves the pod gets nothing |
| `dev`   | none: the spec names the local e2e spec that covers it |

**How a new plugin or command is forced in.**

1. A unit test reads `BUILTIN_PROVIDER_PACKAGES`, `BUILTIN_AGENT_PACKAGES` and `BUILTIN_LOGIN_PACKAGES` (the only way a plugin ships) and every folder under `plugins/`. Each must have a gate spec. A plugin without one fails CI.
2. The spec's kind must match what the plugin offers: a manifest that offers `code` or `board`, or an agent package, cannot say `none`. One case per `credentialTypes[]` entry of an agent manifest and per connect method of a provider manifest is required; a missing one fails the same test.
3. The commands record is typed by capability, so a missing capability fails typecheck. Adding a capability to the list makes every plugin of that kind fail until it adds the command.
4. Route coverage: after the run, the checker replays every request the fakes recorded through the real `matchRequest` with the case's grant. Every compiled route must have carried the real value at least once. A route nobody used fails. So a new route needs a command, and a dead route (the `/**` fault) is caught.
5. Unknown requests: a fake answers a request it has no handler for with 501 and records it. Any recorded 501 fails the gate, even when the tool exited 0. So a tool that starts calling a new endpoint after a version bump is caught.
6. Missing credentials: a fake answers a request that needs a credential and has none as the real host would (401 or 404), and records it. Every such record fails the gate unless the case lists it as an expected refusal (`other_repo_gets_no_credential`).
7. Placeholders upstream: a fake that sees a placeholder string anywhere in a request fails the gate.
8. A fast test in `packages/core` compiles every shipped plugin's pod access from the spec fixtures and checks that each path template can match a request built from it. It catches a dead route in seconds, before any image is built.

There is no list of accepted gaps: the gate passes only when every plugin and capability passes.

**How the fakes are made faithful.**

- Protocol: real TLS with SNI on the real host names and port 443, HTTP/1.1 keep-alive, gzip bodies, chunked server-sent events for the model APIs, and git served by `git http-backend` (the existing doubles).
- Auth: a fake accepts only the exact real value in the exact slot the real service reads (the header with its scheme, the Basic pair, the query names). Everything is private by default. Each fake also holds a second repository, project, card or issue for which it would accept the same token, so BR-12 is proven by the broker and not by the fake being strict.
- Bodies: fixtures written from each service's published API reference, with the source named in the fixtures README, as the plugins' existing fixtures are. The real tool is the checker of shape: `gh`, `glab` and the agent CLIs parse the answer, and the command's output must hold values that come only from the fixture (the pull request URL, the comment text, the model's reply).
- GraphQL: the fake answers by the operation the pinned CLI really sends. An operation it does not know is an unknown request (rule 5).
- Model APIs: scripted. Turn one answers with a tool call that runs `agentdesk-status done "gate ok"`; turn two ends. The gate waits for that status line from the real runner. This proves the CLI used the proxy, trusted the run CA, accepted the placeholder's shape, sent the credential in the declared slot on the paths it really uses, and read a streamed answer through the scrubber.
- Tool versions are pinned in the image and in the plugins, so the calls are stable between bumps, and a bump is re-proven by the same gate.

**How it blocks.**

- `ci.yml`: the `images` job runs the gate after it builds and smokes the images. `images` is already needed by `gate / ci-passed`, so a failure blocks the merge.
- `release.yml`: a new job builds the worker and runner images from the release tag and runs the gate. The job that pushes images needs it. A failed gate publishes nothing (BR-16).
- Both workflow changes wait for a human, as the repo rules say for CI.

**What the gate cannot prove without real accounts.**

- That the real service accepts what the fake accepts: the permissions of a real token for each call (for example, that a minted GitHub App token may run each GraphQL operation `gh` sends), or the scopes of a scoped Jira token.
- That the real service limits a token as its documentation says. D1 rests on GitHub limiting a minted token to its one repository.
- Real host behaviour the fake does not model: bot and abuse rules, rate limits, HTTP/2, redirects to hosts no plugin declares (release downloads, attachment stores), and answers that changed after a fixture was written.
- A change on the vendor's side after the gate ran. The tools are pinned; the services are not.
- A real sign-in file refresh: token rotation rules of the real sign-in host.
- That a model picks the right command. The gate proves the commands work when run.
- Cluster wiring: network policies, the broker's pod check and its service. Those are covered by their own tests (ADR 0107), not by this gate.

So the first real run of each plugin after a release is still its first proof against the real service. The gate removes the faults that can be found without one: dead routes, missing routes, tools that ignore the proxy or the CA, wrong slots, leaks, and plugins nobody tested.

### Data model

Migration: No schema change.

### API

No new endpoint. No route changes.

### Folder structure

```text
packages/plugin-sdk/
├── src/
│   ├── pod-access.ts                    # M  vars, help
│   ├── version.ts                       # M  2.9.0
│   └── testkit/
│       ├── broker-gate.ts               # A  gate spec type, capabilities, defineBrokerGate
│       └── index.ts                     # M  export
└── test/schemas.test.ts                 # M  vars, help

packages/core/
├── src/broker/route-match.ts            # M  bare /** matches
├── src/broker/grant.ts                  # M  vars and help compiled through
├── src/kube/job-spec.ts                 # M  vars and AGENTDESK_ACCESS_HELP as literal env
└── test/broker/
    ├── route-match.test.ts              # M  bare /** cases, written first
    └── builtin-routes.test.ts           # A  every shipped plugin's routes can match

packages/contracts/
└── src/schemas/prompt-templates.ts      # M  default ticket prompt names AGENTDESK_ACCESS_HELP

apps/worker/
├── src/activities/run.activities.impl.ts  # M  vars and help into the pod env
└── test/run.activities.int.test.ts        # M  Jira run gets placeholders and vars only

plugins/<each of the 13>/
└── gate/spec.ts                         # A  gate spec (login: none; fake-scm: dev)

plugins/github-scm/src/pod-access.ts     # M  repository subtree, GraphQL (D1)
plugins/gitlab-scm/src/pod-access.ts     # M  /user, project list by D2, GraphQL (D1)
plugins/trello-tracker/src/pod-access.ts # M  GET below the card
plugins/jira-tracker/src/pod-access.ts   # A  Jira pod access
plugins/jira-tracker/src/board.ts        # M  podAccess on the board part
plugins/codex-agent/src/pod-access.ts    # M  sign-in file (#605)
plugins/opencode-agent/src/pod-access.ts # M  credentials file (#605)
plugins/*/test/pod-access.test.ts        # M/A one per changed plugin

scripts/
├── smoke-broker.sh                      # M  runs every gate spec; closed network
├── smoke-broker.test.ts                 # M
├── broker-gate/hosts.ts                 # A  fake host front, recorder
├── broker-gate/check.ts                 # A  route coverage, unknown, missing, leaks
└── broker-gate-coverage.test.ts         # A  every plugin, part, credential type has a case

.github/workflows/
├── ci.yml                               # M  images job runs the gate
└── release.yml                          # M  gate job before the push

docs/adr/
├── 0105-provider-plugins-and-connections.md  # M  Jira pod access, vars, help, gate spec duty
└── 0107-run-sandbox-and-secrets.md           # M  routes, gaps closed, gate in CI
```

### Third-party libraries

| Library | New or existing | Used for | Approval |
| ------- | --------------- | -------- | -------- |
| None new | | The fakes are Node built-ins and the existing doubles | |

### Services and integrations

| Service | New or existing | How it is used |
| ------- | --------------- | -------------- |
| CI `images` job | Changed | Runs the gate after the image builds |
| Release workflow | Changed | Runs the gate before any image is pushed |
| Pinned `glab` download | Existing (approved for the smoke check) | Fetched and checked before the gate's network is closed |

### Configuration

No config change.

### Other decisions

- Sensitive paths: the PR gets `review:sensitive` and a high-effort security review. It changes CI, so it waits for a human.
- ADRs: no new ADR. ADR 0105 and ADR 0107 are rewritten in place by this PR.
- No new dependency, so there is no "Needs approval" section.

## Testing

Draft. Not yet confirmed by the human.

| Rule  | Behaviour | Layer | Where the test lives | E2E env |
| ----- | --------- | ----- | -------------------- | ------- |
| BR-1  | Agent CLI signs in and completes a turn, per credential type | unit + gate | `route-match.test.ts`, `builtin-routes.test.ts`; gate cases of the three agent specs | — |
| BR-2  | Resume in a new pod | gate | agent specs, `resume_turn` | — |
| BR-3  | Sign-in file through the broker | unit + integration + gate | plugin `pod-access.test.ts`, `proxy-server.test.ts`, worker refresh test; agent specs, `refresh_answered` | — |
| BR-4  | Clone, fetch, push | integration + gate + e2e | `proxy-server.test.ts`; code specs; local e2e with the fake SCM | local |
| BR-5  | `gh` reads | gate | `plugins/github-scm/gate/spec.ts` | — |
| BR-6  | `gh pr create`, `gh pr edit`, "Authorized by" | gate | same, through the image's `gh` wrapper | — |
| BR-7  | `gh` comments and the comment id | gate | same; the run's `agentdesk: posted` line | — |
| BR-8  | `glab` commands | gate | `plugins/gitlab-scm/gate/spec.ts`, also with a path prefix | — |
| BR-9  | Trello read and comment | integration + gate | `proxy-server.test.ts`; `plugins/trello-tracker/gate/spec.ts` | — |
| BR-10 | Jira read and comment | unit + integration + gate | `plugins/jira-tracker/test/pod-access.test.ts`, `run.activities.int.test.ts`; `plugins/jira-tracker/gate/spec.ts` | — |
| BR-11 | Public read elsewhere | gate | code specs, `public_read_elsewhere`; Claude spec, `plugin_install` | — |
| BR-12 | Other repository, project, card, issue gets no credential | integration + gate | `proxy-server.test.ts`; every code and board spec | — |
| BR-13 | No real value in the pod or the logs | gate | checker: logs, env files and fake records searched for each real value | — |
| BR-14 | Login plugin gives a pod nothing | unit + gate | `broker-gate-coverage.test.ts`; login specs | — |
| BR-15 | Gate fails on each kind of gap | unit | `broker-gate-coverage.test.ts`, checker tests with one seeded fault per rule | — |
| BR-16 | Failed gate publishes nothing | CI | `release.yml` job order, read by a script test | — |

### Not provable by e2e

- BR-1 to BR-3, BR-5 to BR-12: the local stack has a fake agent and a fake code host, and tests may not use the network. The gate proves them with the real tools against fake hosts.
- BR-13 to BR-16: CI behaviour. Unit tests of the checker and the gate itself prove them.

### Fakes and fixtures

- Existing: the loopback git and echo doubles; the Trello double; plugin fixtures built from published API references.
- New: GitHub REST and GraphQL fake; GitLab REST and GraphQL fake; Jira fake (site form and `api.atlassian.com` form); model API fakes for the three agents; sign-in host fake for the token endpoint. All fixtures name their source and hold invented values only.

### Security tests

- Other repository, project, card and issue get no credential, with a fake that would accept the token (BR-12).
- No placeholder reaches a fake; no real value reaches a pod or a log (BR-13).
- Jira: a ticket ref outside the board's project, or a missing ref, gives no access; the email never reaches the pod.
- GraphQL is declared for every code connection (D1). It is not limited to the run's repository; #638 tracks this.
- Sign-in files: no stored refresh token in any credential value, template or pod file.

### Coverage risks

- `images/runner` and the scripts are not counted by the coverage gate. Their proof is the gate and the script tests.
- New plugin code (`pod-access.ts` of Jira, changed routes) is covered by each plugin's `pod-access.test.ts`.

## Delivery

One PR with every fix and the gate (owner's choice, 2026-12-23). Sign-in on QA stays broken until it merges. It touches CI, so it waits for a human.

Build order inside the PR, one or more commits each:

1. **Matcher fix.** `route-match.ts`, its failing test first, and `builtin-routes.test.ts`.
2. **Gate in CI.** `ci.yml` runs `smoke-broker.sh`; `release.yml` runs it before the push. Fix what its first run shows.
3. **Agent cases.** Model API fakes; real `claude`, `codex`, `opencode` with a key and a token; resume; Claude plugin install. Fix what the gate shows in the runner or the plugins.
4. **Gate framework.** Spec type and capabilities in the test kit; a spec for all 13 plugins; the coverage test; the checker (route coverage, unknown, missing, leaks); the closed network. Moves the existing GitHub, GitLab and Trello cases into specs.
5. **GitHub.** GraphQL route (D1); `gh` read, create, edit and comment cases; the wrapper's "Authorized by" case; ADR 0107.
6. **GitLab.** GraphQL route (D1) and project routes (D2); `glab` cases; a path prefix case; ADR 0107.
7. **Jira and Trello.** SDK `vars` and `help` (2.9.0); Jira `podAccess` and fake; Trello reads below the card and a comment case; ADR 0105 and 0107.
8. **Codex sign-in file** (#605), with its gate case.
9. **OpenCode credentials file** (#605), with its gate case.

## Agent calls

- Agent call: `scripts/smoke-broker.sh` stays the entry point and becomes the gate (ci: ADR 0107 and the earlier plan already name it; one script, not two).
- Agent call: GitHub gets the whole API subtree of the run's own repository (plugin: the minted token is the real limit; a list of sub-paths breaks silently).
- Agent call: GitLab `GET /user` is always declared (plugin: `glab` needs it; it shows only the token's own account).
- Agent call: Jira routes cover API versions 2 and 3 (plugin: version 2 takes a plain-text comment).
- Agent call: Jira covers read and comment on the run's own issue only; no attachments, search, links or transitions (plugin: they cannot be tied to one issue, or were not asked for).
- Agent call: Trello gains read-only routes below the run's own card (plugin: the prompt asks for the whole ticket).
- Agent call: `vars` and `help` are added to pod access; `help` may be struck by the owner (sdk: Jira's base address cannot be guessed by the pod).
- Agent call: the gate runs on every code change, not only on release (ci: the `images` job already builds both images; a fault is cheaper to find on the PR).
- Agent call: the gate's network has no route to the internet (ci: a hidden need for a real host must fail, not pass by luck).
- Agent call: sign-in files follow the step 4 design of the credential broker spec unchanged, with a JWT-shaped placeholder only if the gate shows a CLI needs it (plugin: no second design for the same thing).

## Open questions

None open. The owner can change any agent call.

- **D1. Routes that cannot be limited to one repository (GraphQL). Decided (owner's choice, 2026-12-23): allow GraphQL for every connection, for now.** A run can then reach whatever its token can reach, not only its own repository. Follow-up: #638.
- **D2. Width of the GitLab project API. Agent call: A**, the named list in "Fixes per plugin" (merge requests, issues, repository reads, labels, milestones, pipeline and job reads). CI variables, hooks, members and settings stay closed.
- **D4. GitHub token permissions for checks. Agent call: A**, ask for read access to checks, statuses and actions when the installation has them, as a later small change.
