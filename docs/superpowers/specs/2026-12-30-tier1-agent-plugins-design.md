<!-- dev-plan: kind=spec id=tier1-agent-plugins rev=2 hash=a1856d173198 source=issue#752 -->
# Tier 1 agent plugins design

Status: draft. Sensitive paths: run Job/runner (runner image and hooks), secrets/tokens (`podAccess`, sign-in renewal).
Source: issue #752

## Summary

Teams whose AI tool is Gemini CLI or GitHub Copilot CLI cannot use it in Agent Desk today: both only show as "Coming soon".
This adds both as agent plugins. A project admin can add one, use it in spawners, and people can watch, answer and resume its runs like those of today's agents. Each way to sign in has its own setup guide.
The Coming soon list of agents is removed entirely: people see only agents they can use. Both new agents support resume. Cursor and Grok Build are out of scope.
Everything is built from vendor documents and fake vendor hosts. No real vendor account is used.

### User and data flow

```mermaid
flowchart TD
    subgraph key["Key"]
        direction LR
        k1["existing"] ~~~ k2["modified"] ~~~ k3["new"]
    end
    subgraph people["People"]
        member(["Member"])
        admin(["Project admin"])
    end
    subgraph start3["Third party (trigger)"]
        board["Ticket board"]
    end
    subgraph ours["Agent Desk (our system)"]
        direction TB
        subgraph web["Web app"]
            page["Run page"]
            spawn["Spawner form"]
            add["Add connector, setup Agent step"]
        end
        subgraph api["Backend · API"]
            control["Run resume, terminal relay"]
            config["Plugin list, agents, spawners"]
        end
        subgraph plugs["Backend · Plugins (in API and worker)"]
            plug["Gemini CLI and Copilot CLI plugins"]
        end
        subgraph data["Data"]
            settings[("agents, rules, platform_plugin_settings, org_plugin_settings")]
            secrets[("Secret store")]
        end
        subgraph intakes["Backend · Intake and workflow"]
            ticks["Temporal: schedules"]
            intake["API and worker: run intake"]
            runs[("runs")]
            temporal["Temporal: run workflow, capacity check"]
        end
        subgraph work["Backend · Worker"]
            start["Run start, sign-in renewal"]
        end
        subgraph infra["Infra · Kubernetes"]
            agent["Run pod: agent container, tmux"]
            cli["Run pod: Gemini CLI or Copilot CLI, its scripts"]
            gateway["Run pod: gateway sidecar"]
            grant[("Per-run grant")]
            broker["Credential broker"]
        end
        subgraph results["Backend · Results"]
            logs["Worker: log reader, ticket comments"]
            events[("runs status, run_transcript_entries, run_activity, run_usage_entries")]
            feed["API: run reads, live feed"]
        end
    end
    subgraph third["Third party (outside our system)"]
        tracker["Code host, ticket board"]
        site["Other public site"]
        vendor["Google, GitHub Copilot, or the admin's own model provider"]
    end
    key ~~~ people
    member -->|"22 watches, answers, resumes"| page
    page -->|"23 terminal input, or resume"| control
    control -->|"24a resumes run"| temporal
    control -->|"24b joins terminal"| agent
    admin ==>|"1 picks agent, reads guide, pastes credential"| add
    add -->|"2 loads choices, saves agent, asks for test"| config
    config ==>|"3a reads form and guides, checks file, runs test"| plug
    config -->|"3b stores agent, spawner; reads if plugin is on"| settings
    config -->|"3c stores credential"| secrets
    plug ==>|"4 Gemini API key, own provider: model list"| vendor
    config ==o|"5 shows cards, guide, test result"| add
    admin -->|"6 picks agent, model"| spawn
    spawn -->|"7 saves spawner, or Run now"| config
    config -->|"8a saves schedule"| ticks
    config -->|"8b Run now"| intake
    ticks -->|"8c schedule or polling is due"| intake
    member -->|"8d comments or replies"| board
    board -->|"9 comment, by webhook or polling"| intake
    settings -->|"10 command, agent, model"| intake
    intake -->|"11a adds run"| runs
    intake -->|"11b starts or resumes run"| temporal
    temporal -->|"12 slot is free, or sign-in near expiry"| start
    runs -->|"13a run, agent, model"| start
    settings -->|"13b address, is the plugin on"| start
    secrets <-->|"13c reads credential, saves renewed sign-in file"| start
    plug ==>|"13d start settings, allowed hosts"| start
    start ==>|"14 Google sign-in file near expiry: renews token"| vendor
    start ==>|"15a prompt, placeholders"| agent
    start ==>|"15b real credential, allowed hosts"| grant
    agent ==>|"16 starts CLI, or resumes its session"| cli
    cli ==>|"17a limited network"| gateway
    cli ==>|"17b full network, host in grant"| broker
    cli -->|"17c full network, other host"| site
    gateway -->|"18a host in grant"| broker
    gateway -->|"18b other allowed host"| site
    grant -->|"18c real credential, allowed hosts"| broker
    broker -->|"19a git and ticket calls, token added"| tracker
    broker ==>|"19b model calls, real credential added"| vendor
    cli ==>|"20a state, transcript, activity lines"| logs
    logs -->|"20b run comments"| tracker
    logs -->|"20c redacted entries, run state"| events
    events -->|"20d state, entries"| feed
    feed ==o|"21 shows state, transcript, activity"| page
    feed ~~~ vendor
    classDef existing fill:#f6f8fa,stroke:#6e7781,stroke-width:1px,color:#1f2328
    classDef modified fill:#ffd866,stroke:#9a6700,stroke-width:3px,color:#1f2328
    classDef new fill:#116329,stroke:#4ac26b,stroke-width:5px,color:#ffffff
    classDef layer fill:transparent,stroke:#8c959f
    class admin,member,board,spawn,config,control,settings,secrets,ticks,intake,runs,temporal,start,grant,gateway,broker,logs,events,feed,tracker,site,k1 existing
    class add,page,agent,k2 modified
    class plug,cli,vendor,k3 new
    class key,people,start3,ours,web,api,plugs,data,intakes,work,infra,results,third layer
    style ours fill:transparent,stroke:#8c959f,stroke-width:3px
    style start3 fill:transparent,stroke:#8c959f,stroke-width:3px,stroke-dasharray:6 4
    style third fill:transparent,stroke:#8c959f,stroke-width:3px,stroke-dasharray:6 4
```

## Business rules

Confirmed by the human at planning time.

### Goal

A team whose AI tool is Gemini CLI or GitHub Copilot CLI can add it to a project, start runs with it from spawners, and watch, answer and resume them like today's agents.

In scope: the removal of the whole agent Coming soon list (all ten names, Cursor included); the two agents; their credentials, models and effort, transcript, state and activity, resume, tests, runner image and user guides.

### Actors

| Actor                           | May do                                                                                  |
| ------------------------------- | --------------------------------------------------------------------------------------- |
| Owner, org admin, project admin | Configure agents (`agent:update`, `secret:update`) and pick them in spawners (`rule:*`) |
| Member                          | Start runs by command and control their own runs                                        |
| Viewer                          | Watch runs                                                                              |
| Platform admin, org admin       | Switch the plugins on and off                                                           |

No new permission or role.

### Rules

Surface: UI (the outermost surface the change reaches: people pick, configure and watch the agents in the web app)

| Id    | Category            | Rule                                                                                                                                                                                                                                                                     |
| ----- | ------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| BR-1  | conditional-display | When a shipped new agent's plugin is enabled, a project admin opening Add connector sees it as a choice with logo and name.                                                                                                                                              |
| BR-2  | conditional-display | When the two plugins are enabled and an admin opens the project setup agent step, Gemini CLI and GitHub Copilot CLI are cards that can be picked.                                                                                                                        |
| BR-3  | conditional-display | When an admin picks Gemini CLI, the form offers "API key", "Vertex AI" and "Sign-in file", and shows only the fields of the selected one.                                                                                                                                |
| BR-4  | persistence         | When an admin saves it with a valid credential, the agent is listed after a reload and the credential is never shown again.                                                                                                                                              |
| BR-5  | feedback-state      | When an admin runs Test connection, Gemini's API key and Copilot's "API endpoint and key" show the existing result words; the other choices show "Not checkable".                                                                                                        |
| BR-6  | conditional-display | When an admin picks a model, only models that agent supports are listed, and a typed name can be used.                                                                                                                                                                   |
| BR-7  | conditional-display | When a spawner uses the agent, only the effort levels it supports are offered; with none, the Effort field is disabled and says "This agent has no effort setting; its default applies."                                                                                 |
| BR-8  | state-transition    | When a spawner naming the agent fires, the run starts with that agent, works on the repository and reaches done or needs you.                                                                                                                                            |
| BR-9  | feedback-state      | When a member opens the run, they see its live state and a transcript of messages and tool results.                                                                                                                                                                      |
| BR-10 | conditional-display | When the agent reports none of tasks, subagents and background jobs and there is no current task, the member sees "Activity is not reported by this agent" instead of "No activity reported yet". Runs from before the activity feature keep "No activity reported yet". |
| BR-11 | state-transition    | When a stopped or paused run of Gemini CLI or GitHub Copilot CLI is resumed, that run's own earlier conversation continues, not a new or another one.                                                                                                                    |
| BR-13 | state-transition    | When a waiting run gets `/reply`, the agent receives the answer and continues.                                                                                                                                                                                           |
| BR-14 | state-transition    | When the vendor refuses a key or token, or refuses a Google sign-in when the run starts, the member sees the run failed or needing a person, not working; the run never uses another credential.                                                                         |
| BR-15 | side-effect         | When a run prints its credential, the transcript, log, activity and ticket comments do not show it.                                                                                                                                                                      |
| BR-16 | permission          | When a member or viewer opens Connections, they cannot add, see or change these agents.                                                                                                                                                                                  |
| BR-17 | permission          | When a platform or org admin switches the plugin off, it leaves the choices and new runs with it fail; started runs can resume.                                                                                                                                          |
| BR-18 | conditional-display | When an admin picks a credential choice of a new agent, "Read the setup guide" opens the guide of that choice.                                                                                                                                                           |
| BR-19 | content             | When a guide is opened, it says where to create each value, which plan or permission it needs, how it is billed, common errors, and links the vendor's docs with the date checked.                                                                                       |
| BR-20 | conditional-display | When an admin opens the setup agent step, they see only agents that can be picked, with no Coming soon section.                                                                                                                                                          |
| BR-21 | conditional-display | When the agent reports only some kinds, the member sees the items of those kinds, with no note and no 0 for the others.                                                                                                                                                  |
| BR-22 | content             | When any Gemini CLI guide is opened, it says that a used-up quota, an overloaded service or a wrong model name can leave a run showing as working, and to check the run's terminal; the sign-in file guide adds a sign-in withdrawn during a run.                        |
| BR-23 | conditional-display | When an admin picks GitHub Copilot CLI, the form offers "GitHub token" and "API endpoint and key"; the address field shows only for the second.                                                                                                                          |
| BR-25 | validation          | When "API endpoint and key" is selected without an address, key or model, or with an address that is not public https, the form refuses to save and shows an error on that field.                                                                                        |
| BR-26 | validation          | When the pasted Google sign-in file is not one a run can use, saving is refused with what a usable file needs.                                                                                                                                                           |
| BR-27 | content             | When the Google sign-in file guide is opened, it says only Code Assist Standard or Enterprise licences work and that free, AI Pro and AI Ultra accounts do not.                                                                                                          |
| BR-28 | content             | When the GitHub token guide is opened, it says the token belongs to one person, that all the project's runs use that person's Copilot plan, and that classic tokens do not work.                                                                                         |
| BR-29 | content             | When the Google sign-in file guide is opened, it says to set `GOOGLE_CLOUD_PROJECT` as a project variable to the licence's Google Cloud project ID.                                                                                                                      |
| BR-30 | persistence         | When a run with a Google sign-in file lasts longer than its short-lived access token, it goes on working and nobody pastes the file again.                                                                                                                               |
| BR-31 | validation          | When the project has a variable with the same name as the agent's credential variable (for example `GEMINI_API_KEY`), the run fails at start and the reason names the variable.                                                                                          |
| BR-32 | permission          | When a person who may create projects but may not change agents or their credentials opens the project setup agent step, they see only the project's own agent, and no other installed agent is shown.                                                                   |

BR-12 and BR-24 were dropped. Their ids are not reused.

### Not observable

- Pinned install and image content: no user sees them. BR-8 covers their effect.
- Contract and runner tests: proof, not behaviour.
- The guides index: a repository document. BR-18 covers opening a guide.

### States

No new run, session or connection state; the moves of ADR-0108 apply. An agent's provider cannot change after it is created. Effort and model freeze when a spawner fires.

### Limits and validation

Existing limits apply: name, model id of 1 to 200 characters, public https address, sign-in file of at most 64 KiB.

| Agent              | Credential choice    | What is entered                                                                        |
| ------------------ | -------------------- | -------------------------------------------------------------------------------------- |
| Gemini CLI         | API key              | A Gemini API key                                                                       |
| Gemini CLI         | Vertex AI            | A Google Cloud API key                                                                 |
| Gemini CLI         | Sign-in file         | The Google sign-in file; Code Assist Standard or Enterprise licence only               |
| GitHub Copilot CLI | GitHub token         | A person's fine-grained token with Copilot Requests; classic `ghp_` tokens do not work |
| GitHub Copilot CLI | API endpoint and key | An OpenAI-compatible public https address, a key and a model name, all required        |

There is no form field for a Google Cloud project ID or region. A Google Cloud API key needs neither. The sign-in file needs the project ID, set as the project variable `GOOGLE_CLOUD_PROJECT` (BR-29).

Only effort levels the plugin declares are offered. Both agents declare none. Gemini CLI has no effort flag. Copilot CLI has one whose levels depend on the model; the human decided to keep Copilot without an effort setting.

### Edge cases

- **Credential rejected, expired or lacking the plan:** the existing Test connection words, and the run shows the agent's error.
- **Plugin switched off:** as in ADR-0114.
- **No agent plugin enabled:** the existing "no agents are enabled" message shows, with nothing under it.
- **Resume:** both agents support it, as both vendors document. There is no "cannot resume" case, field or page state. The gate's resume case and the reply case must pass for both. A failure is a defect to fix in that agent's PR, not a reason to drop resume. An agent that still cannot resume is not shipped: stop and report to the human.
- **`/clear` typed in the terminal:** a later resume reopens the conversation from before it. This is a limit.
- **Gemini CLI run stops on a used-up quota, an overloaded service or an unknown model name:** the run stays "working" and holds its sandbox until a person looks or the project's time limit applies. The CLI fires no hook there. The message is in the terminal, and the guide explains it (BR-22). This is an accepted gap, not wanted behaviour, so no test pins it.
- **Google sign-in withdrawn while a run is working:** the same accepted gap. At run start the same case fails with a clear reason (BR-14).
- **Refused Gemini API key:** not part of those gaps; BR-14 applies. If it fires no hook, stop and report to the human.
- **The pinned CLI swaps the credential for another token inside the sandbox, seen against the fakes:** that sign-in choice stops and is reported (ADR-0107).

### Tenancy and permission

Agent configs and credentials are project data; another org or project gets 404. No route changes. Existing permissions, all project level except the plugin switches:

| Surface                | Permission                                                                                                                       | Tenant data                                           |
| ---------------------- | -------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------- |
| Agent list, models     | `agent:read`                                                                                                                     | The project's agents                                  |
| Agent form, credential | `agent:update`, `secret:update`                                                                                                  | The project's agents and their credential             |
| Setup Agent step       | `project:create`, `agent:read`, `project:read` to open it; `agent:update` and `secret:update` to see every enabled agent (BR-32) | The project's own agent and the enabled agent plugins |
| Spawner form           | `rule:*`                                                                                                                         | The project's spawners                                |
| Run page and streams   | `run:read`; terminal `terminal:attach`                                                                                           | The project's runs                                    |
| Plugins pages          | `platform-setting:*`, `plugin-setting:*`                                                                                         | Platform and org plugin switches                      |

No built-in role reaches BR-32's view today: owner and org admin hold all of these permissions, and custom roles do not exist. Hiding the other agents is display only; the API still refuses the save.

A project's conversation belongs to the project. GitHub copies local Copilot CLI sessions to the token owner's personal account by default, so that sync is turned off for every run (see Copilot session sync). An upload cannot be undone by turning sync off later.

### Lifecycle, compatibility and side effects

- The credential is in the SecretStore, write-only, replaced or removed with the agent. Old runs keep the frozen agent name.
- No record needs migrating: no agent of these providers can exist today (the API answers 422).
- An install on the default `PROVIDER_PLUGINS` gets the new agents switched on after the upgrade, unless `PLUGINS_DEFAULT_ENABLED=false`. An install that sets the list itself shows nothing for the new agents until the operator adds the ids.
- Existing agents, spawners and runs are unchanged.
- The Coming soon chips go for everyone. An agent is offered only when its plugin is installed and enabled. The API goes on refusing any provider that is not installed (422).
- The disabled notifications bell also reads "coming soon". It is not part of the agent list and stays.
- Ticket text reaches the CLI as data, never through a shell string. Transcript and activity text is redacted.
- The existing ticket comments and live events are used; there is no new kind.
- Docs and PRs say the agents were tested against fakes only.

### Out of scope

- Cursor and Grok Build, in full, docs included: no plugin, form, guide, test, blocker note, evidence or alternative (the human changed the requirement). The only trace is the removal of the old Cursor chip and logo in PR 1; the refusal tests keep `cursor` as one of the ids that are not installed.
- Any test with a real vendor account (excluded by the human).
- A fragile editor-dependent workaround (stated in the issue).

## Architecture

Confirmed by the human at planning time. CLI facts were read on 2026-12-30 from vendor docs and the unpacked pinned packages; no CLI was run.

### Overview

```mermaid
flowchart LR
    subgraph app["Control plane"]
        web["Web (apps/web)"]
        api["API (apps/api)"]
        worker["Worker (apps/worker)"]
        registry["Plugin registry (packages/core)"]
        store[("SecretStore")]
        broker["Credential broker"]
    end
    subgraph plugins["plugins/*"]
        gem["gemini-cli-agent"]
        cop["github-copilot-cli-agent"]
    end
    subgraph pod["Run pod (images/runner)"]
        cli["Gemini CLI or Copilot CLI in tmux"]
    end
    vendor["Google, GitHub Copilot, own provider"]
    web -->|"existing routes"| api
    api --> registry
    worker --> registry
    registry -->|"one import each"| gem
    registry -->|"one import each"| cop
    api -->|"credential"| store
    api -->|"model list, test"| vendor
    worker -->|"reads credential"| store
    worker -->|"grant"| broker
    worker -->|"Job with placeholders"| cli
    worker -->|"renews Google sign-in"| vendor
    cli -->|"calls with placeholders"| broker
    broker -->|"real credential"| vendor
    cli -->|"state, transcript, activity"| worker
    classDef new fill:#116329,stroke:#4ac26b,color:#ffffff
    classDef changed fill:#ffd866,stroke:#9a6700,color:#1f2328
    class gem,cop,cli new
    class web,registry changed
```

- **Plugins.** Provider code lives only in `plugins/gemini-cli-agent` and `plugins/github-copilot-cli-agent`, with plugin ids `gemini-cli` and `github-copilot-cli`. Core gets one import and one list entry each in `builtin.ts`.
- **SDK and contracts.** The SDK contract stays at 2.21.0. No schema or route changes.
- **Coming soon list.** `packages/contracts/src/agent-coming-soon.ts` and its export are deleted. An id that no installed plugin carries still gets 422 on `/provider`. See Coming soon removal.
- **API and worker.** No behaviour change is expected in `apps/api` or `apps/worker` source (only comments that name the old list), and no workflow or activity change. The plugin's `podAccess` feeds the existing grant.
- **Skills.** Both use the skill folder `.agents/skills`. Both CLIs read it, and `skillLinkFolder` already falls back to it. The web fixtures of both agents use the same value. The agent-to-skills-folder list in `packages/contracts/src/skill-store.ts` stays, and no entry is added: an id with no entry gets `.agents/skills`. So a new agent needs no line in contracts, as ADR-0111 says.

### Coming soon removal

- The setup step's picker shows installed agents only. The chips, their label and CSS, and the `available` flag leave `ProviderPicker`; the list leaves `o.$org.projects.new.$step.tsx`; `ComingSoonOptionView` and `comingSoon` leave the mocks; the muted tint leaves `ProviderMark`, because only the chips used it.
- Today that step also marks an installed agent as not available when the person may not change agents, so it shows as "Coming soon", which is wrong. After the change `agentProviders` leaves the other agents out, so that person sees only the project's own agent (BR-32).
- PR 1 deletes the seven logos no plugin or fixture uses: `cursor`, `amp`, `google-antigravity`, `cline`, `goose`, `qwen-code` and `kiro`. `gemini-cli` and `github-copilot-cli` stay, because the promoted web fixtures send them. The `aider` monogram exception in `providerLogos.test.ts` goes too, and the header comment of `providerLogos.ts` changes. That test allows only logos a plugin sends, and it is not weakened.
- From PR 1 on, Storybook, the web mocks and the mock e2e show both new agents. The real product does not: its pickers list only the plugins the API returns. The fixture table is only a fallback for a saved agent whose plugin is off, and no agent of these kinds can exist before its own PR.
- If WI-11 or WI-12 stops an agent for good, its fixture, stories and logo are removed then.
- Tests that used the list get fixed ids of providers that are not installed. The 422 cases stay.
- The top bar's "Notifications (coming soon)" is another feature and stays.

### Data model

Migration: No schema change.

`agents.provider` is free text. The credential types stay within the existing check on `agents.credential_type`: `api_key`, `oauth_token`, `auth_json`. RLS is unchanged.

### API

No new or changed endpoint. The existing agent, plugin and rule routes serve the new manifests. No WebSocket or webhook change.

Naming: no path is added or changed, so `docs/conventions/backend.md` §12 has nothing new to cover.

### Runner and launch

The CLI's interactive screen runs in tmux, not the one-shot `-p` mode, so attach, reply and idle work as today. Prompt and model reach the CLI as quoted environment expansions.

|                | Gemini CLI                                                                                                        | GitHub Copilot CLI                                                                                                                                  |
| -------------- | ----------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------- |
| Pinned package | `@google/gemini-cli` 0.74.1                                                                                       | `@github/copilot` 1.0.129                                                                                                                           |
| Start          | `gemini --approval-mode yolo --skip-trust [--model=] --session-id "$AGENTDESK_AGENT_SESSION_ID" -i "$PROMPT"`     | `copilot --allow-all --no-auto-update --disable-builtin-mcps --sync-session=off [--model=] --session-id="$AGENTDESK_AGENT_SESSION_ID" -i "$PROMPT"` |
| Resume         | The start command with `--resume "$AGENTDESK_AGENT_SESSION_ID"` in place of `--session-id`, and without `$PROMPT` | The same, with `--resume="$AGENTDESK_AGENT_SESSION_ID"`                                                                                             |
| Managed config | `runner/managed-config.json`, copied to `/etc/gemini-cli/settings.json`                                           | `runner/managed-config.json`, copied to `/etc/github-copilot/policy.d/agentdesk.json`                                                               |
| Integrity      | `install.sha256`                                                                                                  | `install.sha256`, plus `install.verify` on the linux-arm64 binary                                                                                   |
| Session log    | `~/.gemini/tmp/<project>/chats/session-*.jsonl`                                                                   | `~/.copilot/session-state/<id>/events.jsonl`                                                                                                        |
| Self-update    | Off by settings                                                                                                   | Off by `--no-auto-update`                                                                                                                           |

- `--disable-builtin-mcps` stops Copilot's built-in GitHub server from acting on GitHub with the Copilot token beside the run's own repository access.
- **Gemini hook names.** A repository file can switch off a hook whose name it knows. `prepare.sh` therefore copies the system settings to `$RUN_DIR`, gives every hook a random name at each start, and points `GEMINI_CLI_SYSTEM_SETTINGS_PATH` at the copy. The `/etc` file stays as the source. The CLI matches a named hook by its name only, so the command stays fixed. Limit: the agent runs as the same user, so this stops repository files, not hostile code in the pod.
- **Gemini system settings, exact:**
  - `general.enableAutoUpdate: false` and `general.enableAutoUpdateNotification: false`
  - `general.sessionRetention.enabled: false` (otherwise chats older than 30 days are deleted and a late resume loses them)
  - `privacy.usageStatisticsEnabled: false`
  - `security.auth.selectedType` and `security.auth.enforcedType`, per credential choice (see Configuration)
  - `security.disableYoloMode: false`
  - `hooksConfig.enabled: true` and `hooksConfig.notifications: false`
  - `hooks`
- **Dockerfile.** Mode 0644 is set on each managed config inside the existing copy loop, instead of naming each file. Copilot refuses group-writable policy files. Both managed configs are named in `runner.json` `managedConfigs`.
- **Licence.** Copilot's licence allows unmodified redistribution inside an application that does more than the CLI, with its licence text kept. The image keeps that text.
- Neither agent has a `plugins.sh`, and `installsPluginsWithoutRunningCode` stays unset.
- The image grows by roughly 370 MB unpacked.

### Resume

Both agents must support resume (the human's decision). Both vendors document it; no CLI was run.

- **By the run's own session id**, never `--resume latest` or `--continue`. The agent may start other sessions of the same CLI in the run, `--continue` also looks at the branch, and Gemini's `latest` starts a new conversation with only a warning when it finds none. A given id that does not exist fails visibly in Gemini; in Copilot this must be proven.
- **The id on a start.** `prepare.sh` makes a random UUID, writes it to `$HOME/.agentdesk/agent-session-id` on the run volume, replacing any older one, and exports it as `AGENTDESK_AGENT_SESSION_ID`.
- **The id on a resume.** `prepare.sh` reads the file and checks that it holds a UUID. Otherwise it ends the pod with the entrypoint's existing line and exit code: `agentdesk: resume failed (no saved session)`, 79. It writes the line to fd 4, because its own output is discarded. The worker already maps this exit to "no saved session was found", so worker, API and SDK do not change.
- **Three resume forms**, in `commands.sh`:
  - Reply (`AGENTDESK_RESUME_NOTE_FILE` set): adds `-i` with the same fixed frame as Codex. It names the file, never its text.
  - After an auto requeue (`RUN_CONTINUE` set): adds `-i` with the same fixed continue prompt as Codex.
  - Neither: no `-i`. The conversation opens and waits.
- **Storage.** Both CLIs keep sessions under the home folder on the run volume, at the paths in the table above.
- **Copilot restore dialog.** `prepare.sh` unsets `COPILOT_ENABLE_INTERRUPTED_SESSION_RESTORE`, so no dialog waits for a person after a killed pod.
- **To check first, Gemini.** In the CLI's code the first prompt does not wait for the saved history to finish loading, so it might go out without the earlier conversation. This has not been seen; only a run shows it.
- **To check first, Copilot.** Its reference names `-i` with `--resume` and an explicit session id, but shows no full example.
- **Proof.** The model request after a resume must hold text from the earlier turn. This is checked in the first task of each agent PR and in the gate's `resume_turn`. Today's gate checks only the final word, which a new conversation would also pass.

### Copilot session sync

By default the CLI uploads the conversation to the token owner's GitHub account. It is turned off. These facts were read in the 1.0.129 package and GitHub's docs, not run.

- `--sync-session=off` is on the start command and on every resume form. An explicit `off` never exports, whatever the settings say, and flags win over every settings file.
- Other Copilot sessions the agent starts do not get that flag. So before every start and resume `prepare.sh` sets `remoteExport: false` and `remoteSessions: false` in `~/.copilot/settings.json` and keeps the other keys. A repository's settings file cannot change either key.
- `prepare.sh` unsets `COPILOT_HOME`, so a project variable cannot move that file.
- The CLI has no managed setting for sync.
- Limit: the agent, or a person in the terminal, can still turn sync on by hand. The recorded session-sync upload goes to `api.github.com/cmc_internal/...`. No token route covers that path. Whether the broker stops the upload has not been tested.
- First task of the Copilot PR: with the GitHub token choice, the fake account allows cloud session storage. Every request is recorded on start, on resume and for a second `copilot -p` session. None may carry a session upload. If one does and cannot be turned off, the GitHub token choice stops and the human is told. The own-provider choice has no GitHub sign-in, so it has nothing to sync to.

### Credential choices, models and effort

The three existing credential types are reused as slots. The plugin gives the label a person sees.

| Agent                            | Label                | Type                                                                                            | Models                                                                                                      | Test connection |
| -------------------------------- | -------------------- | ----------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------- | --------------- |
| Gemini CLI (first, preselected)  | API key              | `api_key`                                                                                       | Live from `GET generativelanguage.googleapis.com/v1beta/models`, keeping those that support generateContent | The same call   |
| Gemini CLI                       | Vertex AI            | `oauth_token`                                                                                   | Built-in names                                                                                              | `unsupported`   |
| Gemini CLI                       | Sign-in file         | `auth_json`, with `signInFile`, `checkedOnSave`, and `brokerVerified` once the gate case passes | Built-in names                                                                                              | `unsupported`   |
| Copilot CLI (first, preselected) | GitHub token         | `oauth_token`                                                                                   | Built-in names                                                                                              | `unsupported`   |
| Copilot CLI                      | API endpoint and key | `api_key`, with `baseUrl.requiredFor: ['api_key']`                                              | Live from `<address>/models`; a model is required                                                           | The same call   |

- Both set `effortLevels: []`, `modelOptional: true` and `credentialOptional: false`. Gemini has no address field.
- Built-in Gemini names come from the pinned CLI's own valid-model list, without previews.
- Built-in Copilot names are `claude-opus-5.5`, `claude-sonnet-5.5`, `claude-haiku-5.5`, `gpt-6.2-sol`, `gpt-6.2-astra` and `gemini-4-carbon`. Any other id can be typed. Whether a plan allows a model shows only at run time.
- Copilot's own provider is OpenAI-compatible chat completions on public https. Azure, Anthropic, Google and Responses API provider types are not offered, and the guide says so.
- Neither manifest sets `pricing`, so runs show tokens, not cost. Usage lines are sent only where the session log holds token counts: Gemini documents them; Copilot's must be proven from its log.

### Credentials and the broker

The SecretStore and the broker grant work as today: the pod holds placeholders only.

| Choice               | Broker routes                                                                                                                                          | How the credential is attached | Pod variable or file                                                    |
| -------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------ | ----------------------------------------------------------------------- |
| Gemini API key       | `generativelanguage.googleapis.com/**`                                                                                                                 | `x-goog-api-key`, bare key     | `GEMINI_API_KEY`, no `placeholderPrefix`                                |
| Gemini Vertex AI     | `aiplatform.googleapis.com/**`, `aiplatform.us.rep.googleapis.com/**`, `aiplatform.eu.rep.googleapis.com/**`                                           | `x-goog-api-key`               | `GOOGLE_API_KEY`                                                        |
| Gemini sign-in file  | `cloudcode-pa.googleapis.com/**`, `oauth2.googleapis.com/tokeninfo`, `www.googleapis.com/oauth2/v2/userinfo`                                           | Bearer                         | `~/.gemini/oauth_creds.json`, from the `AGENT_CREDENTIAL_FILE` template |
| Copilot GitHub token | `api.githubcopilot.com` and its `individual`, `business` and `enterprise` variants, `/**`; on `api.github.com` only `/user` and `/copilot_internal/**` | Bearer; `bearer` on one call   | `COPILOT_GITHUB_TOKEN`, `placeholderPrefix: 'github_pat_'`              |
| Copilot own provider | The host of the address, `/**`; no GitHub host                                                                                                         | Bearer                         | `COPILOT_PROVIDER_API_KEY`, `placeholderPrefix: 'sk-'`                  |

- **Google sign-in file.** The worker keeps the refresh token and renews at `oauth2.googleapis.com/token`, through the existing `signInExpiresAt` and `refreshSignIn`. The broker answers the pod's own `POST oauth2.googleapis.com/token` itself. The pod's file holds the placeholder, a dummy refresh token and a far `expiry_date`, and no id token. A file without a refresh token gives no pod access, so it is refused on save (BR-26).
- **Google's published app secret.** The renewal uses the client id and client secret that Google publishes in the CLI package. Both are commented constants in `plugins/gemini-cli-agent/src/sign-in.ts`. The comment says where Google publishes the secret and that it opens nothing without a person's own sign-in. This is the human's exception to AGENTS.md rule 5 for this one value. If GitHub push protection stops the push, a human allows it; the builder never splits or encodes the value to get around it.
- **Copilot managed settings.** The pinned CLI sends `GET api.github.com/copilot_internal/managed_settings` with the scheme in lower case (`authorization: bearer <token>`), and the broker swaps an exact prefix. So the GitHub token choice has one more route: `GET` only, that path only, prefix `bearer `. The shared broker is not changed.
- **Copilot beside the repository's token.** The Copilot token has no `/repos` or `/graphql` route, so it gives the agent no extra repository access. It can share `api.github.com` with the code host's token, because each route swaps only its own placeholder.
- **No fallback.** With no Copilot credential the run fails at start; it never falls back to `GH_TOKEN`.
- **First task of the Copilot PR.** Run the pinned CLI in the runner image against the broker gate's fake GitHub and Copilot hosts, whose answers are written from the vendor's docs and the package's API schema. It settles the hosts, the header form, whether the prefixed placeholder is accepted, and whether the CLI asks for a token exchange. It cannot settle whether GitHub accepts the calls, so the PR, the guide and the ADR say "not checked with a real account". As built, the first run of the pinned CLI was in a `node:22` slim container against fake hosts, not in the runner image with the broker gate.
- **Stop rule.** If the CLI asks the fake host to exchange the credential for another token, the GitHub token choice does not ship until the worker does the exchange, and this is reported to the human. The own-provider choice is not affected.

### Folder structure

Files named by the architecture, testing, UI and developer areas.

```text
plugins/gemini-cli-agent/
├── package.json                          # A
├── tsconfig.json                         # A
├── vitest.config.ts                      # A
├── src/
│   ├── index.ts                          # A  the plugin package
│   ├── manifest.ts                       # A  labels, choices, models, guides
│   ├── adapter.ts                        # A  launch env, model list, connection test
│   ├── pod-access.ts                     # A  routes and placeholders per choice
│   ├── models.ts                         # A  built-in names and list parsing
│   └── sign-in.ts                        # A  sign-in file: read, expiry, renewal, pod template
├── gate/
│   └── spec.ts                           # A  broker gate cases, one per choice
├── runner/
│   ├── runner.json                       # A  pin, digest, managed config, scripts
│   ├── commands.sh                       # A  start command and three resume forms
│   ├── prepare.sh                        # A  session id, settings copy, sign-in file, CLI variables
│   ├── hook.mjs                          # A  hooks to state lines
│   ├── transcript.mjs                    # A  session log to transcript and usage lines
│   ├── activity.mjs                      # A  activity kinds and items
│   ├── managed-config.json               # A  Gemini system settings, copied to /etc
│   └── test/
│       ├── *.test.ts                     # A  one file per script
│       └── fixtures/                     # A  recorded hooks, transcript, activity
├── test/
│   ├── contract.test.ts                  # A  manifest, choices, guides
│   ├── adapter.test.ts                   # A  models, connection test, launch env
│   ├── pod-access.test.ts                # A  routes, placeholders, refused files
│   └── fixtures/                         # A  models-{ok,401,bad}.json, spike.json
└── docs/user-guides/
    ├── connect-gemini-cli-api-key.md     # A
    ├── connect-gemini-cli-vertex-ai.md   # A
    └── connect-gemini-cli-sign-in-file.md # A
```

```text
plugins/github-copilot-cli-agent/
├── package.json                          # A
├── tsconfig.json                         # A
├── vitest.config.ts                      # A
├── src/
│   ├── index.ts                          # A  the plugin package
│   ├── manifest.ts                       # A  labels, choices, models, guides
│   ├── adapter.ts                        # A  launch env, model list, connection test
│   ├── pod-access.ts                     # A  routes and placeholders per choice
│   └── models.ts                         # A  built-in names and list parsing
├── gate/
│   └── spec.ts                           # A  broker gate cases, one per choice
├── runner/
│   ├── runner.json                       # A  pin, digests, managed config, scripts
│   ├── commands.sh                       # A  start command, three resume forms, address for the check
│   ├── prepare.sh                        # A  session id, sync settings, CLI variables per choice
│   ├── hook.mjs                          # A  hooks to state lines
│   ├── transcript.mjs                    # A  session log to transcript lines
│   ├── activity.mjs                      # A  activity kinds and items
│   ├── managed-config.json               # A  policy hooks, copied to /etc
│   └── test/
│       ├── *.test.ts                     # A  one file per script
│       └── fixtures/                     # A  recorded hooks, transcript, activity
├── test/
│   ├── contract.test.ts                  # A  manifest, choices, guides
│   ├── adapter.test.ts                   # A  models, connection test, launch env
│   ├── pod-access.test.ts                # A  routes, placeholders
│   └── fixtures/                         # A  models-{ok,401,bad}.json, spike.json
└── docs/user-guides/
    ├── connect-github-copilot-cli-token.md   # A
    └── connect-github-copilot-cli-api-key.md # A
```

```text
packages/contracts/
└── src/
    ├── agent-coming-soon.ts              # D
    ├── index.ts                          # M  the export goes
    └── skill-folders.test.ts             # M  both new ids use .agents/skills

packages/core/
├── package.json                          # M  the two plugin packages
├── src/
│   ├── providers/builtin.ts              # M  one import and entry per agent
│   └── kube/fake-pod.mjs                 # M  ENDPOINT_OF entries
└── test/
    ├── agents/registry.test.ts           # M  the new agents
    ├── providers/registry.test.ts        # M  pinned agent list
    ├── broker/builtin-routes.test.ts     # M  Copilot beside the GitHub code part
    ├── kube/job-spec.test.ts             # M  variable name clash rows
    └── redact.test.ts                    # M  sign-in file shape

images/runner/
├── Dockerfile                            # M  mode 0644 in the managed-config loop
└── test/
    ├── dockerfile.test.ts                # M  agent and managed-config lists, modes
    ├── endpoint-guard.test.ts            # M  Copilot own-provider row
    ├── gemini-cli-entrypoint.test.ts     # A
    ├── github-copilot-cli-entrypoint.test.ts # A
    └── stubs/
        ├── gemini                        # A  stub CLI
        └── copilot                       # A  stub CLI
```

```text
apps/api/
├── Dockerfile                            # M  copies the new package.json files
├── src/agents/
│   ├── agents.service.ts                 # M  comment only
│   └── provider-pipe.ts                  # M  comments only
└── test/
    ├── plugin-management.int.test.ts     # M  pinned lists
    └── agents-multi.int.test.ts          # M  literal refused ids; new agents, addresses and files

apps/worker/
├── Dockerfile                            # M  copies the new package.json files
└── test/
    ├── agent-signin-refresh.activity.test.ts # M  a Gemini row
    └── run.activities.int.test.ts        # M  own provider without a model

apps/web/
├── design/next-stories/tier1-agent-plugins/ # D  promoted into src, then removed
├── Dockerfile                            # M  copies the new package.json files
├── src/
│   ├── app/routes/o.$org.projects.new.$step.tsx # M  no chips; only the project's agent when the person may not change it
│   ├── components/
│   │   ├── ProviderPicker.tsx            # M  cards only
│   │   ├── ProviderPicker.module.css     # M  chip styles go
│   │   ├── ProviderPicker.test.tsx       # M
│   │   ├── ProviderPicker.stories.tsx    # M
│   │   ├── ProviderMark.tsx              # M  the muted tint goes
│   │   ├── ProviderMark.module.css       # M
│   │   ├── ProviderMark.test.tsx         # M
│   │   ├── ProviderMark.stories.tsx      # M  unshipped agents and MutedTint go
│   │   ├── AgentPane.tsx                 # M  what refers to the old list goes
│   │   ├── AgentPane.stories.tsx         # M  chips go; one story per choice, a refused file, a phone view
│   │   ├── AgentPane.test.tsx            # M  fixtures; choices and fields
│   │   ├── RunActivity.tsx               # M  the "not reported" line
│   │   ├── RunActivity.test.tsx          # M
│   │   ├── RunActivity.stories.tsx       # M  Unsupported
│   │   └── Transcript.stories.tsx        # M  one per new agent
│   ├── ds/
│   │   ├── providerLogos.ts              # M  seven logos go; the two new agents' stay
│   │   └── providerLogos.test.ts         # M  the list and the aider exception go
│   ├── features/desk/agents.map.test.ts  # M  the list goes
│   ├── features/setup/setup.route.test.tsx # M  two BR-32 cases
│   ├── screens/
│   │   ├── Setup2.tsx                    # M  what refers to the old list goes
│   │   ├── setup.stories.tsx             # M  chips go; Setup2AgentGemini, Setup2AgentOwnOnly
│   │   ├── setup.test.tsx                # M
│   │   ├── connections.stories.tsx       # M  chips go
│   │   └── storyIds.ts                   # M  the two new screen stories
│   └── mocks/
│       ├── agent.ts                      # M  the chips go; new agents
│       ├── index.ts                      # M  the export goes
│       ├── types.ts                      # M  ComingSoonOptionView goes
│       ├── pluginFixtures.ts             # M
│       ├── guides.ts                     # M  keeps a plugin's own sample guide
│       ├── transcript.ts                 # M  the two sample transcripts
│       ├── mocks.test.ts                 # M
│       ├── dto/cliTranscripts.ts         # M  the two sample transcripts
│       ├── dto/plugins.ts                # M  the new plugins, each with a sample guide
│       └── msw/
│           ├── agentsApi.ts              # M  comment only
│           ├── handlers.ts               # M  comment only
│           └── agentsHandlers.test.ts    # M  literal refused ids
└── e2e/
    ├── mock/
    │   ├── agents-editor.spec.ts         # M
    │   ├── agent-model.spec.ts           # M
    │   ├── phone-pages.spec.ts           # M  chips go
    │   ├── rule-effort.spec.ts           # M
    │   ├── run-activity.spec.ts          # M
    │   ├── setup-agent.spec.ts           # M  cards only; BR-32 case
    │   ├── transcript.spec.ts            # M
    │   └── user-guides.spec.ts           # M
    └── local/
        ├── agents-multi.spec.ts          # M  literal refused ids; new cases
        ├── agents-runs.spec.ts           # M
        ├── helpers.ts                    # M  saveCredential per new kind
        ├── platform-plugins.spec.ts      # M
        ├── plugins.spec.ts               # M
        ├── rbac-agents.spec.ts           # M
        ├── setup-agent-wizard.spec.ts    # M
        ├── ticket-reply.spec.ts          # M
        └── user-guides.spec.ts           # M
```

```text
(repo root)
├── .env.example                          # M  the new plugin ids
├── .github/workflows/ci.yml              # M  unit matrix rows (protected)
├── coverage-thresholds.json              # M  80/70 floors (protected)
├── pnpm-lock.yaml                        # M
├── README.md                             # M
├── scripts/
│   ├── coverage-check.ts                 # M  PLUGIN_PACKAGES (protected)
│   └── coverage-ratchet.test.ts          # M
└── docs/
    ├── adr/0105-provider-plugins-and-connections.md # M
    ├── adr/0107-run-sandbox-and-secrets.md # M
    ├── adr/0111-agents-models-prompts-usage.md # M
    ├── adr/0114-plugin-availability.md   # M
    ├── architecture-brief.md             # M
    ├── product-brief.md                  # M
    ├── runbooks/build-an-agent-plugin.md # M
    ├── runbooks/local-dev.md             # M
    ├── runbooks/platform-setup.md        # M
    ├── runbooks/recapture-activity-fixtures.md # M
    └── user-guides/README.md             # M
```

### Third-party libraries

| Library                                    | New or existing        | Used for           | Approval              |
| ------------------------------------------ | ---------------------- | ------------------ | --------------------- |
| `@google/gemini-cli` 0.74.1 (Apache-2.0)   | New, runner image only | The Gemini CLI     | approved by the human |
| `@github/copilot` 1.0.129 (GitHub licence) | New, runner image only | The Copilot CLI    | approved by the human |
| `plugins/gemini-cli-agent`                 | New workspace package  | The Gemini plugin  | approved by the human |
| `plugins/github-copilot-cli-agent`         | New workspace package  | The Copilot plugin | approved by the human |

No new npm library in our own code.

### Services and integrations

| Service                                                      | New or existing | How it is used                                                                                    |
| ------------------------------------------------------------ | --------------- | ------------------------------------------------------------------------------------------------- |
| Google Gemini API, Vertex AI, Code Assist and Google sign-in | New             | Model calls through the broker; model list and test from the API; sign-in renewal from the worker |
| GitHub Copilot API                                           | New             | Model calls through the broker                                                                    |
| The admin's own model provider                               | New             | Model calls through the broker; model list and test from the API                                  |
| SecretStore, broker, Kubernetes, Temporal                    | Existing        | Unchanged                                                                                         |

### Configuration

No new config key.

| Name                         | Kind         | Added or changed                                                   | Where it is set                          | Default                                             | Used by                     | Purpose                       |
| ---------------------------- | ------------ | ------------------------------------------------------------------ | ---------------------------------------- | --------------------------------------------------- | --------------------------- | ----------------------------- |
| `PROVIDER_PLUGINS`           | env var      | Changed: accepts `gemini-cli-agent` and `github-copilot-cli-agent` | `.env.example` lists the ids by hand     | Every built-in agent, from `BUILTIN_AGENT_PACKAGES` | API, worker                 | Which plugins are installed   |
| `AGENTDESK_GEMINI_SIGN_IN`   | pod variable | Added                                                              | Gemini's `launchEnv`                     | none                                                | `commands.sh`, `prepare.sh` | `api_key`, `vertex` or `file` |
| `AGENTDESK_COPILOT_BASE_URL` | pod variable | Added                                                              | Copilot's `launchEnv`, own provider only | none                                                | `commands.sh`, `prepare.sh` | The provider's address        |
| `AGENTDESK_AGENT_SESSION_ID` | pod variable | Added                                                              | `prepare.sh`, both agents                | A random UUID per start; the saved one on a resume  | `commands.sh`               | The run's own CLI session     |

A project cannot set the three pod variables: `AGENTDESK_` is a reserved prefix. `commands.sh` reads the first two for the address check and the launch line, which run before `prepare.sh`. `prepare.sh` then exports the CLI's own variables. It runs only for the agent, not for setup tests.

Gemini. Values are set, not unset, because a repository's `.env` can fill a name that does not exist.

| Variable or setting                 | API key (`api_key`)                         | Vertex AI (`vertex`)                        | Sign-in file (`file`)                                      |
| ----------------------------------- | ------------------------------------------- | ------------------------------------------- | ---------------------------------------------------------- |
| `selectedType` and `enforcedType`   | `gemini-api-key`                            | `vertex-ai`                                 | `oauth-personal`                                           |
| Credential in the pod (placeholder) | `GEMINI_API_KEY`                            | `GOOGLE_API_KEY`                            | `~/.gemini/oauth_creds.json`, from `AGENT_CREDENTIAL_FILE` |
| `GOOGLE_GENAI_USE_VERTEXAI`         | `false`                                     | `true`                                      | `false`                                                    |
| `GOOGLE_GENAI_USE_GCA`              | `false`                                     | `false`                                     | `true`                                                     |
| `GOOGLE_GEMINI_BASE_URL`            | `https://generativelanguage.googleapis.com` | same                                        | same                                                       |
| `GOOGLE_VERTEX_BASE_URL`            | empty                                       | empty                                       | empty                                                      |
| `CODE_ASSIST_ENDPOINT`              | `https://cloudcode-pa.googleapis.com`       | same                                        | same                                                       |
| `GOOGLE_CLOUD_ACCESS_TOKEN`         | empty                                       | empty                                       | empty                                                      |
| `GEMINI_API_KEY_AUTH_MECHANISM`     | `x-goog-api-key`                            | same                                        | same                                                       |
| `GEMINI_CLI_CUSTOM_HEADERS`         | empty                                       | empty                                       | empty                                                      |
| `GOOGLE_CLOUD_PROJECT`              | project's own                               | project's own, not used with a key          | project's own, needed                                      |
| `GOOGLE_CLOUD_LOCATION`             | project's own                               | project's own; `us` or `eu` picks that host | project's own                                              |
| `AGENT_ENDPOINT_URL`                | empty, launch line says `default`           | same                                        | same                                                       |

GitHub Copilot:

| Variable                                                                                                       | GitHub token                                        | Own provider                                                                |
| -------------------------------------------------------------------------------------------------------------- | --------------------------------------------------- | --------------------------------------------------------------------------- |
| Credential in the pod (placeholder)                                                                            | `COPILOT_GITHUB_TOKEN`                              | `COPILOT_PROVIDER_API_KEY`                                                  |
| `COPILOT_PROVIDER_BASE_URL`                                                                                    | unset                                               | `$AGENTDESK_COPILOT_BASE_URL`                                               |
| `COPILOT_PROVIDER_TYPE`, `COPILOT_PROVIDER_WIRE_API`, `COPILOT_PROVIDER_TRANSPORT`                             | unset                                               | `openai`, `completions`, `http`                                             |
| Every other `COPILOT_PROVIDER_*`, `COPILOT_PROVIDERS_CONFIG`                                                   | unset                                               | unset                                                                       |
| `COPILOT_OFFLINE`                                                                                              | unset                                               | `true`, so it never signs in with the repository's `GH_TOKEN`               |
| `COPILOT_API_URL`, `GITHUB_COPILOT_GITHUB_TOKEN`, `COPILOT_ENABLE_INTERRUPTED_SESSION_RESTORE`, `COPILOT_HOME` | unset                                               | unset                                                                       |
| `COPILOT_GH_HOST`                                                                                              | `github.com` (a project's `GH_HOST` stays for `gh`) | same                                                                        |
| `AGENT_ENDPOINT_URL` in `commands.sh`                                                                          | empty, launch line says `default`                   | `$AGENTDESK_COPILOT_BASE_URL`: checked as public, origin on the launch line |
| `GH_TOKEN`, `GITHUB_TOKEN` in the CLI's process, set in `commands.sh`                                          | empty, on every start and resume                    | same, with the broker on or off                                             |
| `trustedFolders` in `~/.copilot/config.json`, written by `prepare.sh`                                          | exactly the repository folder                       | same                                                                        |
| `COPILOT_TELEMETRY_DISABLED`, set by `prepare.sh` on every start and resume                                    | `true`, over a project's own value                  | same                                                                        |

- **No `GH_TOKEN` in the CLI.** After a refused credential the CLI tries `GH_TOKEN`, so `commands.sh` starts it with both names empty. `prepare.sh` cannot do this: `token-env.sh` exports the token again in the shell that runs the start command. The CLI's shells get `GH_TOKEN` back the same way, for `gh`. The pinned CLI's tool shell did get it in a local emulation of the gate cases; the gate on the built image is the check.
- **Folder trust.** The start command stops at "Confirm folder trust", which `--allow-all` does not answer. So before every start and resume `prepare.sh` sets `trustedFolders` to the repository folder only and keeps the other keys; a missing or unreadable file is replaced. `COPILOT_ALLOW_ALL` is not used. Trust loads the repository's own hooks, skills and MCP servers.

When a project saves one of these names as its own variable:

- `GEMINI_API_KEY` or `COPILOT_GITHUB_TOKEN`: the run fails at start with the existing message that names the variable (`ProjectEnvClashError`). Each guide explains it under errors.
- `GOOGLE_API_KEY` or `COPILOT_PROVIDER_API_KEY`: the same clash, only for the choice that uses it.
- An address or sign-in variable: overridden at start as in the tables.

The repository's own commands in the agent's shell see these values too, and the guides say so. `reservedEnvPrefixes` is filled in because the manifest requires it (`GEMINI_`, `GOOGLE_GEMINI_`, `GOOGLE_GENAI_`; `COPILOT_`, `GITHUB_COPILOT_`), but it refuses nothing. No prefix is added to the global list in `packages/contracts/src/schemas/env.ts`, because that would refuse names projects may already use.

### Other decisions

**Events.** The existing state, activity and transcript lines are used. An activity kind is declared `reported` only when a recorded hook payload proves it, otherwise `unsupported`. Copilot has hooks for subagents, so those are reported. Copilot's tasks and background jobs, and all Gemini kinds, must be proven first.

**State when the vendor refuses the credential or a turn fails:**

- Copilot: any `errorOccurred` with `errorContext: model_call` gives `needs_input error -`, whatever `recoverable` says: the CLI marks a refused key and an unknown model recoverable and then fires no other hook. The next tool call or prompt gives `working` again. Other contexts change nothing. A token refused at start fires no hook, so the startup check gives needs-input after 5 minutes.
- Gemini: AfterAgent with `prompt_response` exactly `[no response text]` and no declared state gives `needs_input error -`, without asking for another turn. If text came before the failure, the normal end-of-turn rule applies: one more turn is asked for, and `stop_hook_active` then gives `needs_input undeclared`.
- Known gap, Gemini: on the sign-in screen (a 401) and on the quota, overload or unknown-model dialog no hook fires, so the run stays "working" until a person looks or its time limit ends it. This is written in ADR-0105 and the guide.
- Sign-in file: a sign-in Google no longer accepts fails the run at start with a clear reason (`AgentSignInReauth`), or shows as needs-input by the startup check. If it is withdrawn while a run is working, the known gap applies.
- The error text shows in the terminal; for a refused Gemini key also in Test connection. Copilot policy or plan limits show only at run time.

**First task of each agent PR.** Run the pinned CLI against the gate's fake hosts with a refused credential per choice and an unknown model, and record the hook payloads as fixtures. It also proves resume (see Resume) and, for Copilot, that no session is uploaded. If a refused Gemini API key opens the sign-in screen, stop and report.

**Sensitive paths.** The runner image and hooks, and secrets/tokens. Both agent PRs get `review:sensitive` and a high-effort security review. `ci.yml`, the coverage thresholds and `coverage-check.ts` are protected, so those PRs wait for a human.

No new ADR, metric, workflow or event kind. Load per run is unchanged.

**Pull requests.** Three, in order: (1) promote the next stories and remove the Coming soon list, (2) Gemini CLI, (3) GitHub Copilot CLI.

Docs to update in PR 1:

- `docs/adr/0111-agents-models-prompts-usage.md`: the "coming soon" rule becomes "an id no installed plugin carries is refused 422", with its `Last verified` line.
- `docs/adr/0114-plugin-availability.md`: "or is on the coming-soon list" goes, with its `Last verified` line.
- `docs/product-brief.md`: the Planned line no longer says agents are "shown as coming soon". Both new agents stay under planned, here and in the README, until their own PR.
- `docs/architecture-brief.md`: the plugin contract version, 2.20.0 to 2.21.0. It is stale since PR #758.

Docs to update in the agent PRs, each for what that PR ships:

- `docs/adr/0105-provider-plugins-and-connections.md`: the two plugins, their install digests, and the Gemini gap where no hook fires.
- `docs/adr/0107-run-sandbox-and-secrets.md`: the new credentials and sign-in file through the broker, Gemini's settings copy with random hook names, and the managed config targets.
- `docs/adr/0111-agents-models-prompts-usage.md`: the two agents, no effort levels, no prices, and "not checked with a real account". Each PR also adds to its `Last verified` line. It records resume and session sync too, worded from what WI-11 and WI-12 show, not from this plan:
  - Gemini PR, "Agent plugins": Gemini CLI starts under a random session id that `prepare.sh` saves in `$HOME/.agentdesk/agent-session-id` on the run volume. A resume reopens exactly that id, never the latest session. A missing or invalid id ends the pod with the existing "resume failed (no saved session)", exit 79. It cites the plugin's `commands.sh` and `prepare.sh`.
  - Gemini PR, "Consequences and known gaps": after `/clear` in the terminal, a resume reopens the conversation from before it.
  - Copilot PR, "Agent plugins": the session id bullet names GitHub Copilot CLI too. A new bullet says session sync to the token owner's GitHub account is off, by `--sync-session=off` on start and resume and by `remoteExport: false` and `remoteSessions: false` in `~/.copilot/settings.json`, written before every start and resume.
  - Copilot PR, "Consequences and known gaps": the `/clear` bullet names Copilot too. A new bullet says the agent, or a person in the terminal, can turn sync on by hand, and that the recorded session-sync upload goes to `api.github.com/cmc_internal/...`, that no token route covers that path, and that whether the broker stops the upload has not been tested.
- No change for resume or session sync in ADR-0105, ADR-0107 or ADR-0108: the plugin contract does not change, and their resume rules stay true.
- `docs/runbooks/build-an-agent-plugin.md`: every built-in sets `install.sha256`; add `gate/spec.ts`, `pluginsInstall`, the app Dockerfiles, the CI and coverage lists, the fake-pod table, managed config modes, and the guide step.
- `docs/runbooks/recapture-activity-fixtures.md`: the two agents.
- `docs/runbooks/local-dev.md` and `docs/runbooks/platform-setup.md`: the new plugin ids.
- `docs/product-brief.md`: the plugin table, the usage and activity lines, and the agent moves from planned to available.
- `docs/architecture-brief.md`: the agent CLIs, the agent plugin list, agent settings, sign-in files and the plugin folder tree.
- `README.md`: that PR's own agent moves from planned to available, and nothing else in the planned list changes.
- `docs/user-guides/README.md`: the five new guides.

## UI and Storybook

Screens and components this changes:

- No new route, screen, control, query or stream. The web reads agents from the effective plugin list.
- Changed by data only: the setup wizard's Agent step (`Setup2`); Connections, Add connector (`ProjectPluginPicker`, then `AgentPane`); agent rows; the spawner form; the platform and org Plugins pages; run detail.
- Changed component: `RunActivity`. When tasks, subagents and background jobs are all `unsupported` and there is no current task, it says "Activity is not reported by this agent". `legacy` keeps "No activity reported yet". There are no per-kind notes. This ships in PR 1.
- Loading, empty and error states exist on every touched screen; none is added. With no usage lines the panel keeps "No usage data for this run."
- Changed component: `ProviderPicker`. It shows cards only: the "Coming soon" label, the chips and the `available` field go. With no card, the existing text stays: "No agents are enabled for this organization. Ask an organization admin." It keeps its one-column stack.
- Changed component: `ProviderMark`. The `muted` tint goes.
- Changed in the setup Agent step: with nothing picked it shows one card per installed agent and no field. A person who may not change agents or their credentials sees only the project's own agent (BR-32): one card, with the provider fixed and the saved credential shown as set.
- Gemini CLI picked, in the setup step and in AgentPane: its three credential choices, API key preselected. At 390px the three choices still show in AgentPane.
- GitHub Copilot CLI picked: its two choices, GitHub token preselected. The address field shows only for "API endpoint and key", and a model is then required.
- Sign-in file refused on save: AgentPane shows the error on the credential field (text under Copy).
- Reused, with no new behaviour: ProjectPluginPicker, AgentPane, SecretField, ModelPicker, EffortPicker, GuideLink, GuideDialog, PluginRow, Transcript.
- The logo keys are `gemini-cli` and `github-copilot-cli`, and the manifests use them. Both marks stay. Each manifest sets `transcript` marks to match its CLI.
- `displayName` equals `capabilities.label`, because Add connector shows the first and AgentPane the second.
- An install whose own `PROVIDER_PLUGINS` lacks the new ids does not show the new agents. The "Notifications (coming soon)" bell in `TopBar.tsx` stays.
- Existing design tokens, roles, focus handling and permissions apply. The new activity line is plain text, like the line it replaces.

User flows:

- **Add:** Add connector, card, AgentPane, guide link, paste credential, Save agent, connection test, row status.
- **Setup:** Agent step, card, guide link, credential, model, Continue. With no credential: "Paste the token to continue." (existing).
- **Use:** spawner form, pick the agent; model and effort come from that plugin.
- **Failures, all existing:** refused credential, address unreachable, model list fallback, plugin switched off.
- **Resume, with today's screens:** a stopped or paused run, Resume, "resuming", live again with the earlier conversation. A `/reply` on the ticket resumes a waiting run with the answer. Automatic resume after a lost pod works as today. No "cannot resume" state is needed.

Copy:

- Gemini CLI choices: "API key", "Vertex AI", "Sign-in file". GitHub Copilot CLI choices: "GitHub token", "API endpoint and key". The first is preselected.
- Help texts, each ending "It is saved write-only and never shown again.":
  - Gemini API key: "Create a key in Google AI Studio. Billed by Google to the project that owns the key."
  - Gemini Vertex AI, value label "Google Cloud API key": "Paste a Google Cloud API key that can use Vertex AI. Billed to the Google Cloud project that owns the key."
  - Gemini sign-in file: "Paste the oauth_creds.json file Gemini CLI writes when you sign in with Google. It works only with a Gemini Code Assist Standard or Enterprise licence. Also add GOOGLE_CLOUD_PROJECT as a project variable."
  - Copilot GitHub token: "Paste a fine-grained personal access token with the Copilot Requests permission. Runs use that person's Copilot plan."
  - Copilot endpoint key: "The key of your own model provider. No GitHub account is needed for the model. Billed by that provider."
- Value labels: "API key" (Gemini API key), "Google Cloud API key" (Vertex AI), "oauth_creds.json contents" (sign-in file), "GitHub token" (Copilot GitHub token) and "API key" (Copilot endpoint).
- Model help, both agents: "Rules that don’t name a model use this one."
- Copilot address help: "Must be an OpenAI-compatible chat-completions endpoint on public https. The model must support tool calling and streaming."
- Sign-in file refused on save: "A run cannot use this file. Paste the whole oauth_creds.json file from a Google sign-in; it must include a refresh token."
- Activity: "Activity is not reported by this agent".
- Effort, existing: "This agent has no effort setting; its default applies."
- The model field offers "<agent name> default". Rows whose choice has no test call read "Not checkable". Both are existing words.
- Copy never says an agent was tested with a real account, and help texts do not say "Usage cost shows on each run." No badge or warning is added.

Guides, one per credential choice, each linked from `docs/user-guides/README.md`:

- `connect-gemini-cli-api-key.md`, `connect-gemini-cli-vertex-ai.md`, `connect-gemini-cli-sign-in-file.md`, `connect-github-copilot-cli-token.md`, `connect-github-copilot-cli-api-key.md`.
- They have the sections of `connect-codex-api-key.md`: before you start, who can do it, create it, enter it in Agent Desk with the field table, errors, and official links with the date checked.
- Each states the billing, that the value is never shown again, and exactly how to get it.
- The Copilot token guide also says this token is separate from the project's GitHub connection. It says Agent Desk turns session sync off, and not to turn it on in the terminal, because a copy already uploaded stays in the token owner's account.

Storybook, as drawn in the next stories:

- Fixtures: the new plugins in `mocks/dto/plugins.ts` `agentPluginDtos`, with a sample guide each, and one sample transcript per new agent in `mocks/dto/cliTranscripts.ts`.
- New in AgentPane: `AddGeminiApiKey`, `AddGeminiVertexAi`, `AddGeminiSignInFile`, `AddGeminiSignInFileRefused`, `AddCopilotToken`, `AddCopilotEndpointAndKey` and `PhoneAddGemini` (390px).
- New in Setup: `Setup2AgentGemini` and `Setup2AgentOwnOnly`.
- New in Transcript: `GeminiCli` and `GitHubCopilotCli`. Each shows a user message, agent text, a failed command, a file read, an edit with its diff, a new file and a closing message.
- Changed: ProviderPicker (all, cards only); ProviderMark `AllSmall`, `AllMedium` and `AllLarge` (installed agents only), with `MutedTint` removed; ProjectPluginPicker (through fixtures); RunActivity `Unsupported`; the Setup2 and Connections stories, which lose the chips.
- **Samples, to check against the real CLIs at build time:** the Gemini model names (`gemini-2.5-pro`, `gemini-2.5-flash`), both transcript looks (marks and layout) and tool names, and the guide text. They are the drawing's own, not decisions. Each agent PR checks its fixture, sample transcript and model names against the built manifest and the pinned CLI, and corrects them.
- **Skill folder:** the drawn fixtures have `.gemini/skills` and `.github/skills`, also samples. A separate step right after the promote sets both to `.agents/skills`. The next-stories folder itself is not edited. No drawn story shows the value.

Next stories: `apps/web/design/next-stories/tier1-agent-plugins/`: Components/AgentPane#AddGeminiApiKey, Components/AgentPane#AddGeminiVertexAi, Components/AgentPane#AddGeminiSignInFile, Components/AgentPane#AddGeminiSignInFileRefused, Components/AgentPane#AddCopilotToken, Components/AgentPane#AddCopilotEndpointAndKey, Components/AgentPane#PhoneAddGemini, Screens/Setup#Setup2AgentGemini, Screens/Setup#Setup2AgentOwnOnly, Screens/Setup (Setup2 stories changed: no chips), Screens/Connections (changed), Components/ProviderPicker (changed), Components/ProviderMark#AllSmall, Components/ProviderMark#AllMedium, Components/ProviderMark#AllLarge (changed; MutedTint removed), Components/ProjectPluginPicker (changed), Components/RunActivity#Unsupported (changed), Components/Transcript#GeminiCli, Components/Transcript#GitHubCopilotCli. Approved by the human with no changes.

**Blocker: stories first.** The plan's first task promotes the next stories into `apps/web/src`; before it is done, no task that implements this UI in `apps/web/src/{app,features}` or wires it to data starts. No UI implementation work begins until that is done. The whole folder is promoted once, as the first task of PR 1 (WI-13).

## Testing

Confirmed by the human at planning time. Everything is proved from vendor documents and fake tests: no token, no live run. "New agents" means both, run as a table.

| Rule  | Behaviour                                                                                                                                                                                                                                                                                                | Layer                               | Where the test lives                                                                                                                                                                                                                                                                                                                                                 | E2E env     |
| ----- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------- |
| BR-1  | The new agents are choices in Add connector                                                                                                                                                                                                                                                              | unit, integration, e2e              | core registry tests; `apps/api/test/plugin-management.int.test.ts`; e2e local `platform-plugins.spec.ts`, mock `agents-editor.spec.ts`                                                                                                                                                                                                                               | local, mock |
| BR-2  | Both agents are cards in the setup step                                                                                                                                                                                                                                                                  | component, e2e                      | `ProviderPicker.test.tsx`, `setup.test.tsx`, `mocks.test.ts`; e2e mock `setup-agent.spec.ts`, local `setup-agent-wizard.spec.ts`, a case per agent                                                                                                                                                                                                                   | mock, local |
| BR-3  | Gemini's exact three choices, each with its own fields                                                                                                                                                                                                                                                   | contract, component, e2e            | Gemini contract test; AgentPane and Setup2 tests; e2e `agents-editor.spec.ts`                                                                                                                                                                                                                                                                                        | mock        |
| BR-4  | Saved agent is listed after reload; credential never shown                                                                                                                                                                                                                                               | integration, e2e                    | `apps/api/test/agents-multi.int.test.ts`; e2e `agents-multi.spec.ts`                                                                                                                                                                                                                                                                                                 | local       |
| BR-5  | Gemini API key and Copilot own provider: ok, 401, 403, 500, bad body, network down, no address (no call). Copilot GitHub token, Vertex AI and sign-in file: `unsupported` with no outbound call. Own provider: `GET <address>/models` with the Bearer key, no key in body or log, two agents never cross | unit, integration, e2e              | plugin adapter tests; `agents-multi.int.test.ts` for the own provider; e2e `agents-editor.spec.ts`: result words for the own provider, "Not checkable" for the GitHub token                                                                                                                                                                                          | mock        |
| BR-6  | Gemini API key filters on generateContent; Copilot own provider lists the ids of `<address>/models` live and drops hostile names; the other three choices list built-in names with no call; a typed name works                                                                                           | unit, e2e                           | plugin adapter tests; e2e `agent-model.spec.ts`: list plus typed name, and the own provider's list comes from its address                                                                                                                                                                                                                                            | mock        |
| BR-7  | `effortLevels` empty; no effort flag on start or resume; Effort disabled with the note                                                                                                                                                                                                                   | contract, unit, e2e                 | manifest and entrypoint tests; e2e `rule-effort.spec.ts`                                                                                                                                                                                                                                                                                                             | mock        |
| BR-8  | A run starts per choice and works; own provider prints the address origin                                                                                                                                                                                                                                | unit, broker gate, e2e              | entrypoint tests; gate `sign_in_and_turn`, `tool_call`; e2e `agents-runs.spec.ts`, one run per agent plus Copilot's own provider                                                                                                                                                                                                                                     | local       |
| BR-9  | Live state and transcript                                                                                                                                                                                                                                                                                | unit, e2e                           | hook and transcript runner tests on fixtures; e2e local in the BR-8 case, mock `transcript.spec.ts`                                                                                                                                                                                                                                                                  | local, mock |
| BR-10 | "Not reported" line: shown when all three are unsupported with no current task; not with a current task; `legacy` keeps its words                                                                                                                                                                        | unit, component/story, e2e          | `runner/test/activity.test.ts`; `RunActivity.test.tsx`, story `Unsupported`; e2e `run-activity.spec.ts`                                                                                                                                                                                                                                                              | mock        |
| BR-11 | Resume continues the run's own conversation, with the same agent and model                                                                                                                                                                                                                               | unit, broker gate, e2e              | `<id>-entrypoint.test.ts`: resume forms and session id file; gate `resume_turn`, one per choice, which checks the earlier conversation; e2e `agents-runs.spec.ts`, one case per agent: pause, resume, same agent and model (TC-26.2, TC-38.1 patterns)                                                                                                               | local       |
| BR-13 | `/reply` reaches the agent                                                                                                                                                                                                                                                                               | unit, e2e                           | entrypoint tests: reply file and continue prompt; e2e `ticket-reply.spec.ts`                                                                                                                                                                                                                                                                                         | local       |
| BR-14 | A refused credential fails the run or needs a person; no fallback                                                                                                                                                                                                                                        | unit, integration, broker gate, e2e | hook tests; `builtin-routes.test.ts`; `agent-signin-refresh.activity.test.ts` and the existing FB-S8 case in `run.activities.int.test.ts`; gate; e2e `agents-runs.spec.ts`: no credential fails at start although the project has a code connection                                                                                                                  | local       |
| BR-15 | A printed credential is not shown                                                                                                                                                                                                                                                                        | contract, unit, broker gate, e2e    | contract suite; canary cases in hook, transcript and activity tests; gate leak findings; e2e `agents-runs.spec.ts`                                                                                                                                                                                                                                                   | local       |
| BR-16 | Member and viewer on a new agent get 403 or the no-access page                                                                                                                                                                                                                                           | integration, e2e                    | existing API guard tests; e2e `rbac-agents.spec.ts`                                                                                                                                                                                                                                                                                                                  | local       |
| BR-17 | Plugin switched off: gone from choices, new runs fail, started runs resume                                                                                                                                                                                                                               | integration, e2e                    | existing availability tests; e2e `plugins.spec.ts` for one new agent                                                                                                                                                                                                                                                                                                 | local       |
| BR-18 | The guide follows the selected choice                                                                                                                                                                                                                                                                    | component, e2e                      | AgentPane and Setup2 tests; e2e mock and local `user-guides.spec.ts`, one local case per choice                                                                                                                                                                                                                                                                      | mock, local |
| BR-19 | Guide content                                                                                                                                                                                                                                                                                            | contract, e2e                       | plugin contract tests with `guideProblems`; e2e `user-guides.spec.ts`; vendor facts by PR review                                                                                                                                                                                                                                                                     | local       |
| BR-20 | No chip and no "Coming soon" text in the Agent step, also when no agent is enabled; only the agent cards                                                                                                                                                                                                 | component, e2e                      | `ProviderPicker.test.tsx`, `setup.test.tsx`; e2e `setup-agent.spec.ts`, scoped to the Agent step because the notification bell uses the same words                                                                                                                                                                                                                   | mock        |
| BR-21 | Partial activity: items only, no notes                                                                                                                                                                                                                                                                   | component, e2e                      | `RunActivity.test.tsx`, existing "no per-kind notes" case; e2e `run-activity.spec.ts`, existing cases                                                                                                                                                                                                                                                                | mock        |
| BR-22 | All three Gemini guides say a run can stay "working"                                                                                                                                                                                                                                                     | contract, e2e                       | Gemini contract test; e2e `user-guides.spec.ts`                                                                                                                                                                                                                                                                                                                      | local       |
| BR-23 | Copilot's exact two choices; the address shows for the second only                                                                                                                                                                                                                                       | contract, component, e2e            | Copilot contract test; AgentPane and Setup2 tests; e2e `agents-editor.spec.ts`, `setup-agent.spec.ts`                                                                                                                                                                                                                                                                | mock        |
| BR-25 | Refused: no address (422 `/baseUrl`); empty key, private or non-https address (400); an address with a GitHub token (422 `/baseUrl`); nothing stored. The Add pane and the setup step refuse a bad address before the agent is created. Missing model: refused by the form, and the run fails at start                                                                                                      | integration, component, e2e         | `agents-multi.int.test.ts`; AgentPane and Setup2 tests; a worker case; e2e local `agents-multi.spec.ts` for address and key, mock `agents-editor.spec.ts` for the model                                                                                                                                                                                              | local, mock |
| BR-26 | Unusable sign-in file: 422 `/value` with the plugin's text, no part of the file echoed, nothing stored; stored as today with the broker off                                                                                                                                                              | unit, integration, e2e              | plugin pod-access tests; `agents-multi.int.test.ts`; e2e `agents-multi.spec.ts`                                                                                                                                                                                                                                                                                      | local       |
| BR-27 | Sign-in file guide names both licences and the three account kinds that do not work                                                                                                                                                                                                                      | contract, e2e                       | Gemini contract test; e2e `user-guides.spec.ts`                                                                                                                                                                                                                                                                                                                      | local       |
| BR-28 | GitHub token guide: one person, that person's plan, no classic tokens                                                                                                                                                                                                                                    | contract, e2e                       | Copilot contract test; e2e `user-guides.spec.ts`                                                                                                                                                                                                                                                                                                                     | local       |
| BR-29 | Sign-in file guide says to set `GOOGLE_CLOUD_PROJECT`                                                                                                                                                                                                                                                    | contract, e2e                       | Gemini contract test; e2e `user-guides.spec.ts`                                                                                                                                                                                                                                                                                                                      | local       |
| BR-30 | The sign-in is renewed during a long run                                                                                                                                                                                                                                                                 | unit, integration, broker gate      | plugin sign-in tests; a Gemini row in `agent-signin-refresh.activity.test.ts`; gate `refresh_answered`                                                                                                                                                                                                                                                               | —           |
| BR-31 | A clashing project variable fails the run, naming only the variable                                                                                                                                                                                                                                      | unit, e2e                           | `packages/core/test/kube/job-spec.test.ts`, every choice; e2e `agents-runs.spec.ts` with `GEMINI_API_KEY`: the value shows nowhere                                                                                                                                                                                                                                   | local       |
| BR-32 | A person who may create projects but not change agents or credentials sees only the project's own agent in the setup step                                                                                                                                                                                | component, e2e                      | `apps/web/src/features/setup/setup.route.test.tsx`, "wizard Agent step" group, two cases: without `agent:update`, and without `secret:update`; the contrast is the existing "every runnable kind is a card to an owner" case. E2e mock `setup-agent.spec.ts`, one case: only the Claude Code card, no OpenAI Codex or OpenCode card or chip; the contrast is TC-53.1 | mock        |
| —     | A repository cannot switch off Gemini's hooks                                                                                                                                                                                                                                                            | broker gate, unit, contract         | Gate repo files whose `hooksConfig.disabled` lists our shipped hook name and our command: `refused_call`, `refused_create` and the state line still pass. Entrypoint test: two starts give different names. Contract test: every shipped hook has a name                                                                                                             | —           |
| —     | A project variable or repository `.env` cannot change the vendor address or sign-in choice; a project's `GH_HOST` stays                                                                                                                                                                                  | unit                                | entrypoint tests, one row per line of the two Configuration tables, per choice                                                                                                                                                                                                                                                                                       | —           |
| —     | An own-provider address that resolves to a private address ends the pod before the agent starts; the launch line shows the origin                                                                                                                                                                        | unit                                | `images/runner/test/endpoint-guard.test.ts`                                                                                                                                                                                                                                                                                                                          | —           |
| —     | The own provider never contacts GitHub                                                                                                                                                                                                                                                                   | broker gate                         | Copilot `gate/spec.ts`: a GitHub host is an unknown request and fails the case                                                                                                                                                                                                                                                                                       | —           |
| —     | The Vertex AI key is swapped only on the three `aiplatform` hosts; its test makes no outbound call                                                                                                                                                                                                       | unit, contract                      | Gemini `pod-access.test.ts`, `contract.test.ts`                                                                                                                                                                                                                                                                                                                      | —           |
| —     | Every managed config has mode 0644; exact pins and lists                                                                                                                                                                                                                                                 | unit                                | `images/runner/test/dockerfile.test.ts`                                                                                                                                                                                                                                                                                                                              | —           |
| —     | A Copilot run's conversation is not uploaded to the token owner's GitHub account                                                                                                                                                                                                                         | unit, broker gate                   | `github-copilot-cli-entrypoint.test.ts`: the flag and the settings file; gate: an upload is an unknown request and fails the case                                                                                                                                                                                                                                    | —           |
| —     | A provider that is not installed is still refused with 422                                                                                                                                                                                                                                               | integration, unit, e2e              | `agents-multi.int.test.ts`, `agentsHandlers.test.ts`; e2e `agents-multi.spec.ts`                                                                                                                                                                                                                                                                                     | local       |
| —     | Both new ids search `.agent/skills` then `.agents/skills` and link into `.agents/skills`, with no new list entry                                                                                                                                                                                         | unit                                | `packages/contracts/src/skill-folders.test.ts`                                                                                                                                                                                                                                                                                                                       | —           |

Every credential choice has a broker gate case: Gemini API key, Vertex AI key and sign-in file (with `refresh_answered`), Copilot GitHub token and own provider. `scripts/broker-gate-coverage.test.ts` demands them.

Hook tests on recorded payloads cover the states in Other decisions:

- Copilot: any `model_call` error gives `needs_input error -`; other contexts change nothing.
- Gemini: the exact `[no response text]` gives `needs_input error -` with no further turn; with text it asks once more, then `stop_hook_active` gives `needs_input undeclared`; a declared state wins.

Resume (BR-11, BR-13), for both agents:

- **Resume forms**, in `<id>-entrypoint.test.ts`: with a reply (the prompt names the reply file, never its text), after an auto requeue (the fixed continue prompt), and with neither (no prompt sent). Each passes the saved session id and keeps the model and the sign-in choice.
- **Session id file**, in the same test: a start writes a new UUID, replaces an older one and passes the same value to the CLI. A resume passes that value and leaves the file as it was. A missing file and an invalid one (empty, not a UUID, shell characters) each print `agentdesk: resume failed (no saved session)`, exit 79 and never start the CLI.
- **Gate `resume_turn`**, one per credential choice: the fake model says a marker text in the start phase. On resume it asks for the "done" command only when the request holds that marker. This is in each new `gate/spec.ts`; no shared gate code changes.
- **Settings:** Gemini's shipped file has `general.sessionRetention.enabled: false`.

Copilot session sync, for both Copilot choices:

- **Flag**, in the entrypoint test: `--sync-session=off` is on the command line on a start and on all three resume forms.
- **Settings file**, in the entrypoint test: on a start and on a resume `prepare.sh` sets `remoteExport` and `remoteSessions` to false in `~/.copilot/settings.json`, keeps other keys, and unsets `COPILOT_HOME`.
- **Gate:** the fake GitHub and Copilot hosts answer only the paths the case declares, so a session upload is an unknown request and fails the case. Its path is never put on an "allowed 404" list.

Sign-in renewal tests use an injected clock and `recordedTransport`: the expiry is read from the file; a renewal keeps the refresh token when Google sends none back; `invalid_grant` gives `reauth`; a 5xx or network failure stays retryable; no error holds a token or the app secret.

First task of each agent PR, with fake vendor hosts and no account:

- Run the pinned CLI in the runner image through a good turn, a refused credential, an unknown model and a quota error. Record hooks, session log, hosts, paths and header form as fixtures.
- Copilot: a call to a token-exchange path, or a reply that would hand the pod a real token, trips the stop rule. The gate then keeps this pinned. What the CLI tries after a refusal is observed with a placeholder `GH_TOKEN` set.
- Gemini: answer the refusal both ways (400 key invalid, and 401). If a refusal fires no hook, stop and report.
- Resume, both agents, recorded in `spike.json`. In each check the model request after the resume must hold text of the earlier turn:
  - a prompt sent together with the resume flag
  - a second resume
  - a process killed in mid-turn
  - a git branch switch
  - a newer session made in the same folder
  - a session that ended before its first turn was saved: it must fail visibly or start the work again, never look resumed with an empty history
- Copilot session sync: record every request with the flag, and run once without it to learn which request an upload makes. If none is seen, `spike.json` says so, and the entrypoint cases are then the only proof.
- `spike.json` marks each fact `documented` or `observed on the fake host`. The PR, ADR-0111 and the guides' source notes state that sign-in, plan limits and model names are not checked against the real vendor.

The Coming soon removal, PR by PR. `providerLogos.test.ts` is not loosened and is green at the end of each PR. Typecheck proves no import of the old list is left.

| PR              | Cards: real API and local stack | Cards: Storybook, web mocks, mock e2e | Ids the real API refuses                    | Agent logos in `providerLogos.ts`                                 |
| --------------- | ------------------------------- | ------------------------------------- | ------------------------------------------- | ----------------------------------------------------------------- |
| 1, list removed | 3                               | 5                                     | the ten old ids, `antigravity`, `nope` (12) | `claude`, `codex`, `opencode`, `gemini-cli`, `github-copilot-cli` |
| 2, Gemini       | 4                               | 5                                     | without `gemini-cli` (11)                   | the same                                                          |
| 3, Copilot      | 5                               | 5                                     | without `github-copilot-cli` (10)           | the same                                                          |

Both new ids leave the refusal list of `agentsHandlers.test.ts` in PR 1, because the web mocks have both agents from then on. BR-10's component and mock e2e cases are in PR 1 too, with the `RunActivity` line.

Existing tests that change with the feature (none is an access test):

- **Refusal cases, kept and not weakened:** `agents-multi.int.test.ts`, local `agents-multi.spec.ts` (TC-51.1, TC-51.4) and `agentsHandlers.test.ts`. They use literal ids, drop the "at least 10" check that only guarded the imported list, and say "not installed" instead of "Coming-soon". TC-51.4 sends `amp` instead of `gemini-cli` from PR 1 on, so later PRs need not touch it.
- **Chips gone, cards kept:** mock `setup-agent.spec.ts` and `phone-pages.spec.ts` (TC-65.3 keeps the stacked cards and page fit), local `setup-agent-wizard.spec.ts`, `ProviderPicker.test.tsx`, `ProviderMark.test.tsx`, `AgentPane.test.tsx`, `setup.test.tsx`, `mocks.test.ts`, `agents.map.test.ts` and `providerLogos.test.ts`.
- **Exact agent lists:** `packages/core/test/providers/registry.test.ts`, `dockerfile.test.ts` and `plugin-management.int.test.ts`.

BR-32's three cases (PR 1) are written first and fail on today's code:

- The person holds `project:create`, `agent:read` and `project:read`; the plugin list needs the last one. The mock e2e case replaces the access answer the way `signInWith` in `desk-access.spec.ts` does, with `project:create` as an extra. That function is private to its file, so share it through the mock e2e helpers or copy its shape.
- Each case waits for the project's plugin list before it checks that other agents are absent: the component cases until the query cache holds the list with all agents, the mock case until the list's answer arrives. Seeing each case fail on today's code first proves the wait works. Until the list arrives, the step shows only the project's own agent to everyone, so an early check proves nothing.

New cases go red first. Random hook names are read from the generated file, never asserted as values. Local e2e waits on run status, never on time. No migration test is needed.

### Not provable by e2e

- **BR-30:** it needs a token to expire (about an hour) and Google's token host, which tests may not call. The worker cases with an injected clock and the gate's `refresh_answered` prove it.
- **BR-14, a vendor's refusal:** the fake pod runs no real CLI. The hook tests and the gate prove it. Its e2e case covers only a missing credential.
- **A new agent's own transcript, activity and resume mechanism:** the fake pod runs Claude's adapter for every kind. Runner tests on captured fixtures and the broker gate prove them. The gate's `resume_turn` proves the CLI's own memory.
- **BR-19, whether the vendor facts are right:** PR review against the vendor's docs.
- **BR-32, on the local stack:** no built-in role reaches this state today. Only owner and admin hold `project:create`, and both also hold `agent:update` and `secret:update` (`packages/db/migrations/0026_seed_role_templates.sql`). The mock e2e case and the two component cases prove it.
- **The rows with `—` as E2E env, other than BR-30:** the layer in the row proves them.

### Fakes and fixtures

- Existing: `recordedTransport`, `FakeKubeGateway`, `MemorySecretStore`, MSW, and the gate's fake hosts on a network with no route out.
- New per agent: a gate fake model host, a CLI stub in `images/runner/test/stubs/`, and an `ENDPOINT_OF` entry in `fake-pod.mjs`.
- New per plugin: `test/fixtures/models-{ok,401,bad}.json`, `test/fixtures/spike.json`, and hook, transcript and activity fixtures under `runner/test/fixtures/`. All are scrubbed and use obvious fake secrets. A hand-written one is named in a `README.md` beside it.
- Web: `mocks/dto/plugins.ts`, `mocks/agent.ts`, `mocks/pluginFixtures.ts`.
- Local e2e: `saveCredential` in `helpers.ts` gets a branch per new kind, and `firstParagraph` in `user-guides.spec.ts` takes the plugin folder as an argument.

### Security tests

- The credential is absent from launch env, errors, the launch line, and hook, transcript and activity lines.
- The pod gets placeholders only, swapped only on the vendor's hosts. No refresh token or real access token is in the pod's env or file. An unusable file declares nothing.
- With the GitHub code part and the Copilot part in one grant, the code placeholder is not swapped on any `githubcopilot.com` host, nor on `/user` or `/copilot_internal/**`. `credentialOptional` is false.
- Google's app secret is not in the pod's env, files or grant placeholders. Tests import the constant and never repeat its text.
- Nested values of the sign-in file are masked (`packages/core/test/redact.test.ts`).
- A prompt with shell characters reaches the CLI as one argument. A session id file with shell characters never reaches it.
- A Copilot conversation is not uploaded: the flag, the settings file and the gate cases above.
- No new route: the existing guard, cross-org and terminal tests stand, and the unknown-provider 422 case stays.

### Coverage risks

- Each new package gets the 80/70 floors, an entry in `PLUGIN_PACKAGES` and a `unit` matrix row in `ci.yml`. Without the row its tests never run. Those files wait for a human.
- `runner/*.mjs` is outside coverage, so the gate will not notice an untested script. The runner cases are therefore named above.

## Today and what to build

Confirmed by the human at planning time. Checked against the code at `112e6457`.

### Today

| Part of the requirement                            | Today   | What the code does now                                                                    | Where                                                                                                                                                                                            |
| -------------------------------------------------- | ------- | ----------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Independent plugin packages on the SDK             | partial | The contract and three plugins exist; the new CLIs are only Coming soon entries and logos | `packages/plugin-sdk/src/agent.ts`, `packages/contracts/src/agent-coming-soon.ts:2-13`, `apps/web/src/ds/providerLogos.ts`                                                                       |
| Registered in `builtin.ts` and `PROVIDER_PLUGINS`  | partial | The registry works; the default list is derived from it                                   | `packages/core/src/providers/builtin.ts:27`, `packages/core/src/config.ts:244`, `.env.example:43-47`                                                                                             |
| Pinned CLI install                                 | partial | Installs npm packages at an exact version                                                 | `images/runner/install-agents.mjs:13-15,75-92`                                                                                                                                                   |
| Runner commands and config                         | partial | Takes any agent folder with `commands.sh`; `/etc` config modes are a hand list            | `images/runner/entrypoint.sh:144-148`, `images/runner/Dockerfile:88`                                                                                                                             |
| Credentials through SecretStore and broker         | partial | The flow is generic; each CLI needs its own `podAccess`                                   | `apps/api/src/agents/agents.service.ts:683`, `apps/worker/src/activities/run.activities.impl.ts:1565-1585`                                                                                       |
| Model and effort options                           | partial | Read from the manifest, checked at spawner save and run start                             | `apps/api/src/rules/rules.service.ts:386-387`, `run.activities.impl.ts:1393-1402`                                                                                                                |
| State, activity, transcript                        | partial | The line protocol, stores and screens are agent-neutral; each CLI needs its own scripts   | `packages/core/src/kube/log-parser.ts:98-108`                                                                                                                                                    |
| Start and resume                                   | partial | Every agent must supply a resume command; no field says "not supported"                   | `images/runner/entrypoint.sh:365-375,524-530`                                                                                                                                                    |
| Unsupported activity declared                      | exists  | Each kind is `reported` or `unsupported`                                                  | `plugins/codex-agent/runner/activity.mjs:6`                                                                                                                                                      |
| Selectable in projects, used by spawners           | exists  | Pickers read the plugin list; a firing freezes the agent                                  | `apps/web/src/app/routes/o.$org.projects.new.$step.tsx:195-205`, `packages/core/src/intake/process-spawner-firing.ts:189-219`                                                                    |
| Headless use, sign-in, licence and models verified | missing | No such evidence in the repo                                                              | nearest shape: `plugins/codex-agent/test/fixtures/spike.json`                                                                                                                                    |
| Contract tests, runner tests, fixtures             | partial | The shared suites exist; per-plugin ones are missing                                      | `packages/plugin-sdk/src/testkit/agent.ts`, `packages/plugin-sdk/src/testkit/index.ts`                                                                                                           |
| Image and pipeline pass                            | partial | Several hand lists need the new packages                                                  | `apps/{api,web,worker}/Dockerfile`, `.github/workflows/ci.yml:108-110`                                                                                                                           |
| User guide per plugin                              | partial | The guide field, checks, dialog and index exist; no guide for the new agents              | `packages/plugin-sdk/src/agent.ts`, `docs/user-guides/README.md`                                                                                                                                 |
| Coming soon list removed (the human's change)      | missing | The list feeds the chips in the setup step; nine logos have no plugin                     | `packages/contracts/src/agent-coming-soon.ts`, `apps/web/src/components/ProviderPicker.tsx`, `apps/web/src/app/routes/o.$org.projects.new.$step.tsx:194-205`, `apps/web/src/ds/providerLogos.ts` |

### Work items

| Id    | Build or change                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          | Today                 | Where                                                                                                                 | For                                                                   |
| ----- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------- | --------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------- |
| WI-1  | Gemini CLI plugin: manifest with three choices, adapter, models, `podAccess`, `src/sign-in.ts`, runner, gate, tests, fixtures. Resume by the run's own session id: `prepare.sh` keeps the id file, `commands.sh` has the three forms                                                                                                                                                                                                                                                                                                                                                                                                                                                     | missing               | `plugins/gemini-cli-agent`                                                                                            | BR-1 to BR-11, BR-13 to BR-15, BR-26, BR-30, BR-31                    |
| WI-2  | GitHub Copilot CLI plugin: manifest with two choices, adapter, models, `podAccess`, runner, gate, tests, fixtures. The own provider has Test connection and a live model list from `<address>/models`; the GitHub token choice has neither. Resume as in WI-1. Session sync off: the flag on start and every resume form, and the user settings file                                                                                                                                                                                                                                                                                                                                     | missing               | `plugins/github-copilot-cli-agent`                                                                                    | BR-1, BR-2, BR-4 to BR-11, BR-13 to BR-15, BR-23, BR-25, BR-31        |
| WI-3  | Registration only; each agent's literal id leaves the real API's refusal cases in its own PR                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             | partial               | `builtin.ts`, core `package.json`, `pnpm-lock.yaml`, `.env.example`, refusal cases                                    | BR-1, BR-2                                                            |
| WI-4  | Runner image: modes in the managed-config loop; Copilot licence text kept                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                | partial               | `images/runner/Dockerfile`                                                                                            | Runner and launch                                                     |
| WI-5  | Wiring: app Dockerfiles, CI matrix, coverage lists and floors, `ENDPOINT_OF`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             | partial               | `apps/{api,web,worker}/Dockerfile`, `ci.yml`, `scripts/coverage-check.ts`, `coverage-thresholds.json`, `fake-pod.mjs` | Folder structure, Coverage risks                                      |
| WI-6  | Web, in each agent PR: check the promoted fixture, sample transcript and model names against the built manifest and the pinned CLI, and correct them. The fixtures, stories and `RunActivity` line themselves arrive with WI-13                                                                                                                                                                                                                                                                                                                                                                                                                                                          | partial               | `apps/web/src`                                                                                                        | BR-1, BR-7, BR-10, BR-21                                              |
| WI-7  | Tests per agent PR: pinned agent lists, a `saveCredential` branch per new kind, new BR-16 cases, and new BR-17 cases for one new agent in the Gemini PR. The other e2e rows go with the work item that builds the behaviour (WI-1, WI-2, WI-6 or WI-8)                                                                                                                                                                                                                                                                                                                                                                                                                                   | partial               | tests named in Testing, `apps/web/e2e/local/{helpers.ts,rbac-agents.spec.ts,plugins.spec.ts}`                         | BR-1, BR-2, BR-16, BR-17                                              |
| WI-8  | Five user guides and the index. `firstParagraph` in the local user guides spec takes the plugin folder as an argument: the Gemini PR makes the change, the Copilot PR reuses it. The GitHub token guide carries the session sync warning                                                                                                                                                                                                                                                                                                                                                                                                                                                 | missing               | `plugins/<id>-agent/docs/user-guides/`, `docs/user-guides/README.md`, `apps/web/e2e/local/user-guides.spec.ts`        | BR-18, BR-19, BR-22, BR-27, BR-28, BR-29, BR-31                       |
| WI-9  | Docs, including the steps missing from `build-an-agent-plugin.md`. ADR-0111 records resume by the saved session id and its `/clear` limit in each agent PR, and session sync off with its limit in the Copilot PR                                                                                                                                                                                                                                                                                                                                                                                                                                                                        | stale                 | files under Docs to update                                                                                            | Other decisions                                                       |
| WI-11 | First task of the Gemini PR: run the pinned CLI against fake hosts; record a refused key, an unknown model, hook payloads and session log as fixtures, and the resume checks under Testing. A resume that cannot be made to work stops the plugin and goes to the human. If a refused key fires no hook, stop and report                                                                                                                                                                                                                                                                                                                                                                 | missing               | `plugins/gemini-cli-agent`                                                                                            | BR-11, BR-13, BR-14                                                   |
| WI-12 | First task of the Copilot PR: run the pinned CLI against fake hosts; record hosts, header form, placeholder prefix, any token handed back, the resume checks under Testing, and whether any request uploads a session, with and without the flag. The stop rule ends it; an upload that cannot be turned off stops the GitHub token choice; a resume that cannot be made to work stops the plugin. Each goes to the human                                                                                                                                                                                                                                                                | missing               | `plugins/github-copilot-cli-agent`                                                                                    | BR-11, BR-13, BR-14, Credentials and the broker, Copilot session sync |
| WI-13 | PR 1. First task: promote the whole next-stories folder. Next, a separate step: set both fixtures' skill folder to `.agents/skills`. Then remove the Coming soon list: the contracts file and export, chips, muted tint, `available` flag, mocks, stories, seven logos, tests that used the list, comments and the PR 1 docs. The `RunActivity` line with BR-10's component and mock e2e cases. BR-32, red first: two cases in `setup.route.test.tsx` (without `agent:update`, without `secret:update`) and one in mock `setup-agent.spec.ts`. The person holds `project:create`, `agent:read` and `project:read`; each case waits for the project's plugin list before checking absence | exists, to be removed | `packages/contracts`, `apps/web`, `apps/api` (comments and tests), docs named under Other decisions                   | BR-10, BR-20, BR-32                                                   |

WI-10 was dropped. Its id is not reused.

### Reuse

- The Codex plugin, the closest shape for a CLI with stdin hooks and an `/etc` config: `plugins/codex-agent/{runner,src,gate}` (WI-1, WI-2). Its `src/sign-in.ts` is the shape for Gemini's (WI-1).
- The OpenCode plugin, the shape for an own-provider address and `install.verify`: `plugins/opencode-agent/{runner,src}` (WI-2).
- Neutral runner helpers: `images/runner/agents/{activity-line,comment-claims,comment-guard,change-request-report,change-request-rules,endpoint-guard,shell-words}.mjs`, `images/runner/agentdesk-status.mjs` (WI-1, WI-2).
- Test kits: `runAgentContractSuite`, `runAgentRunnerContractSuite`, `expectConformingUsageMapper`, `testkit/broker-gate.ts` in `packages/plugin-sdk/src` (WI-1, WI-2).
- Guides: `GuideSchema`, `guideProblems`, `fillGuide` and the index test (WI-8).
- The two logos in `apps/web/src/ds/providerLogos.ts`, which stay (WI-13). Their terms need human confirmation per the note in that file.

### Could break

- **GitHub token overlap.** A GitHub project already puts a `GH_TOKEN` placeholder in the pod. Copilot uses another variable name, and each route swaps only its own placeholder. `builtin-routes.test.ts` protects this.
- **Tests that state the exact agent list** fail until WI-7 changes them; those that use the Coming soon list, until WI-13 does.
- **Gate rules.** An agent without a resume case or a blocking before-tool hook fails `scripts/broker-gate-coverage.test.ts`, so it cannot ship.
- **Projects with their own `GEMINI_API_KEY`** fail a Gemini run by name clash (BR-31). The guide explains it.
- **Default installs** see the new agents enabled at once.

### Rollout and setup

- No table or workflow change, so no migration and no Temporal replay risk.
- An old runner image with a new worker exits 2, "unsupported agent". Ship the image and the worker together.
- PR 1 changes no route or schema, so web and API can roll out in any order.
- No new environment variable, Helm value or secret name. An operator with their own `PROVIDER_PLUGINS` adds the ids to get the agents.

### Order and size

- Everything starts from main at `112e6457`, which has the guide fields.
- Three PRs, one after the other:
  1. The Coming soon removal: WI-13. It is its own concern. It starts with the promote. The setup route still passes the old list and `available` until it is changed, so typecheck is clean only at the end of this PR.
  2. Gemini CLI: WI-11 first, then WI-1, WI-4, WI-5, and its part of WI-3, WI-6, WI-7, WI-8 and WI-9.
  3. GitHub Copilot CLI: WI-12 first, then WI-2, and its part of the rest.
- Today's agent plugins are 3,500 to 5,200 lines each, so each agent has its own PR.
- WI-11 comes first in the Gemini PR and WI-12 first in the Copilot PR. Each can stop its plugin or one sign-in choice, and then the human is told.

### Checked

- **The three Gemini choices fit the three stored types.** Read in `packages/contracts/src/enums.ts`, `packages/plugin-sdk/src/agent.ts` and `packages/db/src/schema/app.ts:261`. The web shows the plugin's label, not the type name.
- **An unusable sign-in file is refused on save.** `checkedOnSave` already does it, so BR-26 needs only the plugin's text.
- **The own-provider address.** `baseUrl.requiredFor` already gives the field, its check and the refusal of an address for the other choice. A missing model is checked in the web and at run start, not when the API saves, as for OpenCode.
- **The address check and launch line run before `prepare.sh`.** So `commands.sh` passes the own-provider address on as `AGENT_ENDPOINT_URL`.
- **Project variable names.** They are checked against the fixed list in `packages/contracts/src/schemas/env.ts`, not the manifest's prefixes. The clash check is in `packages/core/src/kube/job-spec.ts`.
- **Images are linux/arm64 only**, so pinning only Copilot's arm64 binary is right.
- **Resume needs no change outside the plugins.** `prepare.sh` runs before tmux starts, so the exported session id reaches the launch command; it does not run in the setup container. `session-started` is written after `prepare.sh`, so a volume that can resume always has the id file. The worker maps exit 79 to "no saved session was found" (`apps/worker/src/workflows/run.workflow.ts:1708-1710`). A resumed gate pod keeps the volume and gets the reply as a file (`scripts/broker-gate/pod.ts`). The three existing agents resume by newest session; that is not changed here.
- **Not settled by reading:** Copilot's token exchange and header form, and whether it uploads a session (WI-12); Gemini's state after a refused key (WI-11); a prompt sent together with a resume, for both (WI-11, WI-12).

## Needs approval

- `@google/gemini-cli` 0.74.1: the Gemini CLI in the runner image. Approved by the human.
- `@github/copilot` 1.0.129: the Copilot CLI in the runner image, GitHub licence. Approved by the human.
- Workspace package `plugins/gemini-cli-agent`: the Gemini plugin. Approved by the human.
- Workspace package `plugins/github-copilot-cli-agent`: the Copilot plugin. Approved by the human.

## Agent calls

- Agent call: a run of a new agent never falls back to another credential, such as the repository's `GH_TOKEN` (business, architecture: repository access must not silently pay for or authorise the agent)
- Agent call: no form field for a Google Cloud project ID or region (business, ui-ux: a Google Cloud API key needs neither, and a project variable serves the sign-in file)
- Agent call: Copilot's own provider means an OpenAI-compatible address on public https with a required key; no Azure, Anthropic, Google or Responses API types (business, ui-ux, architecture: there is no field to choose a type and nobody asked for one; OpenCode has the same limit)
- Agent call: with the own provider a model name is required (business: Copilot's automatic choice belongs to Copilot's own service)
- Agent call: resume goes by the run's own session id, not `--resume latest` or `--continue` (architecture: the agent may start other sessions of the same CLI in the run, and `latest` can silently start a new conversation)
- Agent call: Copilot's session sync to the token owner's GitHub account is off (business: a project's conversation belongs to the project, and an upload cannot be undone)
- Agent call: ADR-0111 records resume by session id and Copilot's session sync (architecture: its "Agent plugins" part already holds each CLI's own launch and resume facts)
- Agent call: Copilot's entrypoint test also covers the sync settings file and `COPILOT_HOME` (developer: the test plan names only the flag)
- Agent call: accepted limit, a Gemini run stopped by quota, overload or an unknown model stays "working" (business: the CLI fires no hook there; the terminal shows the message and the guide explains it)
- Agent call: accepted limit, a Google sign-in withdrawn while a run is working leaves the run "working" (business: the same reason)
- Agent call: docs and PRs say the agents were tested against fakes only, and a sign-in choice whose CLI swaps the credential inside the sandbox stops and is reported (business: no real account is used, and ADR-0107 forbids the swap)
- Agent call: RunActivity says "Activity is not reported by this agent" when all kinds are unsupported and there is no current task (ui-ux: the requirement forbids showing unsupported as empty)
- Agent call: help texts do not say "Usage cost shows on each run." (ui-ux: neither plugin reports priced usage)
- Agent call: `displayName` equals `capabilities.label` (ui-ux: Add connector shows the first and AgentPane the second)
- Agent call: ProviderPicker keeps its one-column stack (ui-ux: no redesign was asked for)
- Agent call: ids `gemini-cli` and `github-copilot-cli`, with folders `plugins/<id>-agent` (architecture: they are the ids and logo keys used on main, and the id is stored in `agents.provider`)
- Agent call: three PRs in order, the Coming soon removal, then Gemini, then Copilot (architecture: the removal is its own concern, and existing agents are 3,500 to 5,200 lines each)
- Agent call: the disabled notifications bell keeps its "coming soon" text (business: it is not part of the agent list)
- Agent call: a person who may not change agents sees only the project's own agent in the setup step (ui-ux: the other installed agents show there as "Coming soon" today, which is wrong)
- Agent call: PR 1 deletes the seven logos no plugin or fixture uses, and the two new agents' logos stay (developer: the promoted fixtures send them, so `providerLogos.test.ts` stays green)
- Agent call: the whole next-stories folder is promoted once, as the first task of PR 1 (developer: the script has no per-file option and deletes the folder, and the human approved the folder as drawn)
- Agent call: Copilot's policy file is named `agentdesk.json` (architecture: the CLI loads every file there, and an operator can see whose it is)
- Agent call: the BR-17 cases go in the Gemini PR (developer: it is the first that has a new agent)
- Agent call: both use the skill folder `.agents/skills`, and the drawn fixtures are set to it right after the promote (architecture, developer: both CLIs read it, and it is already the fallback, so no new folder is searched or linked)
- Agent call: Copilot starts with `--disable-builtin-mcps` (architecture: its GitHub server would act with the Copilot token beside the run's own repository access)
- Agent call: Gemini's hook names are random per start, in a copy of the system settings (architecture: otherwise a repository file can switch off status and the before-tool check by name)
- Agent call: no `plugins.sh` for either agent (architecture: repository-declared CLI plugins are not in the requirement)
- Agent call: `install.sha256` for both, plus `install.verify` on Copilot's arm64 binary (architecture: the tarball hash covers only the loader)
- Agent call: reuse the three existing credential types (architecture: a fourth needs a contract change and a migration)
- Agent call: no effort levels for Copilot (architecture: levels depend on the model, and a wrong pair may stop the run; the human has since decided to keep it so)
- Agent call: the six built-in Copilot model names (architecture: they are in the 1.0.129 binary and match GA entries on GitHub's supported-models page)
- Agent call: no `pricing` on either manifest (architecture: the price mapping knows only `anthropic` and needs cache-write rates)
- Agent call: no gate extension for the `GH_TOKEN` fallback check (testing: the broker already blocks the harm)
- Agent call: a CLI whose gate case cannot pass is not shipped as supported; its blocker is documented (testing: the existing coverage test leaves no other way)
- Agent call: the fake pod is not extended to per-agent logs (testing: a bigger test seam adds no proof the real CLI does not give)
- Agent call: fixtures are captured from the pinned CLI talking to the gate's fake host where it can (testing: real shapes with no account or personal data)
- Agent call: copy the Codex or OpenCode shape, with no new base package (developer: that is how the current plugins are built)
- Agent call: plan on top of PR #758, now merged (developer: guides need the field it added)

## Open questions

- None.

## E2E requirements

These rules are requirements. Each is what a user can see at the UI; the feature is done when every case below passes as an e2e spec. Derived from this spec's business rules and ADR-0104, ADR-0108, ADR-0111 and ADR-0114, not from the code.

### Rules

| Id | Category | Rule | Source |
| --- | --- | --- | --- |
| BR-1 | conditional-display | When a shipped new agent's plugin is enabled, a project admin opening Add connector sees it as a choice with logo and name. | spec § Business rules, UI and Storybook; Testing |
| BR-2 | conditional-display | When the two plugins are enabled and an admin opens the project setup agent step, Gemini CLI and GitHub Copilot CLI are cards that can be picked. | spec § Business rules |
| BR-3 | conditional-display | When an admin picks Gemini CLI, the form offers "API key", "Vertex AI" and "Sign-in file", and shows only the fields of the selected one. | spec § Business rules, Architecture § Credential choices; UI and Storybook |
| BR-4 | persistence | When an admin saves it with a valid credential, the agent is listed after a reload and the credential is never shown again. | spec § Business rules |
| BR-5 | feedback-state | When an admin runs Test connection, Gemini's API key and Copilot's "API endpoint and key" show the existing result words; the other choices show "Not checkable". | spec § Business rules, Credential choices; UI and Storybook |
| BR-6 | conditional-display | When an admin picks a model, only models that agent supports are listed, and a typed name can be used. | spec § Business rules, Credential choices, models and effort |
| BR-7 | conditional-display | When a spawner uses the agent, only the effort levels it supports are offered; with none, the Effort field is disabled and says "This agent has no effort setting; its default applies." | spec § Business rules, Limits and validation; UI and Storybook |
| BR-8 | state-transition | When a spawner naming the agent fires, the run starts with that agent, works on the repository and reaches done or needs you. | spec § Business rules |
| BR-9 | feedback-state | When a member opens the run, they see its live state and a transcript of messages and tool results. | spec § Business rules |
| BR-10 | conditional-display | When the agent reports none of tasks, subagents and background jobs and there is no current task, the member sees "Activity is not reported by this agent" instead of "No activity reported yet". Runs from before the activity feature keep "No activity reported yet". | spec § Business rules, UI and Storybook |
| BR-11 | state-transition | When a stopped or paused run of Gemini CLI or GitHub Copilot CLI is resumed, that run's own earlier conversation continues, not a new or another one. | spec § Business rules, Resume; ADR-0108 |
| BR-13 | state-transition | When a waiting run gets `/reply`, the agent receives the answer and continues. | spec § Business rules, Resume; ADR-0108 |
| BR-14 | state-transition | When the vendor refuses a key or token, or refuses a Google sign-in when the run starts, the member sees the run failed or needing a person, not working; the run never uses another credential. | spec § Business rules, Edge cases; State when the vendor refuses |
| BR-15 | side-effect | When a run prints its credential, the transcript, log, activity and ticket comments do not show it. | spec § Business rules |
| BR-16 | permission | When a member or viewer opens Connections, they cannot add, see or change these agents. | spec § Business rules, Tenancy and permission; ADR-0104 |
| BR-17 | permission | When a platform or org admin switches the plugin off, it leaves the choices and new runs with it fail; started runs can resume. | spec § Business rules, Edge cases; ADR-0114 |
| BR-18 | conditional-display | When an admin picks a credential choice of a new agent, "Read the setup guide" opens the guide of that choice. | spec § Business rules |
| BR-19 | content | When a guide is opened, it says where to create each value, which plan or permission it needs, how it is billed, common errors, and links the vendor's docs with the date checked. | spec § Business rules |
| BR-20 | conditional-display | When an admin opens the setup agent step, they see only agents that can be picked, with no Coming soon section. | spec § Business rules, Coming soon removal; UI and Storybook |
| BR-21 | conditional-display | When the agent reports only some kinds, the member sees the items of those kinds, with no note and no 0 for the others. | spec § Business rules |
| BR-22 | content | When any Gemini CLI guide is opened, it says that a used-up quota, an overloaded service or a wrong model name can leave a run showing as working, and to check the run's terminal; the sign-in file guide adds a sign-in withdrawn during a run. | spec § Business rules |
| BR-23 | conditional-display | When an admin picks GitHub Copilot CLI, the form offers "GitHub token" and "API endpoint and key"; the address field shows only for the second. | spec § Business rules |
| BR-25 | validation | When "API endpoint and key" is selected without an address, key or model, or with an address that is not public https, the form refuses to save and shows an error on that field. | spec § Business rules, Limits and validation |
| BR-26 | validation | When the pasted Google sign-in file is not one a run can use, saving is refused with what a usable file needs. | spec § Business rules, Limits and validation; UI and Storybook; ADR-0111 |
| BR-27 | content | When the Google sign-in file guide is opened, it says only Code Assist Standard or Enterprise licences work and that free, AI Pro and AI Ultra accounts do not. | spec § Business rules |
| BR-28 | content | When the GitHub token guide is opened, it says the token belongs to one person, that all the project's runs use that person's Copilot plan, and that classic tokens do not work. | spec § Business rules |
| BR-29 | content | When the Google sign-in file guide is opened, it says to set `GOOGLE_CLOUD_PROJECT` as a project variable to the licence's Google Cloud project ID. | spec § Business rules |
| BR-30 | persistence | When a run with a Google sign-in file lasts longer than its short-lived access token, it goes on working and nobody pastes the file again. | spec § Business rules |
| BR-31 | validation | When the project has a variable with the same name as the agent's credential variable (for example `GEMINI_API_KEY`), the run fails at start and the reason names the variable. | spec § Business rules, Configuration |
| BR-32 | permission | When a person who may create projects but may not change agents or their credentials opens the project setup agent step, they see only the project's own agent, and no other installed agent is shown. | spec § Business rules, Tenancy and permission |

### Test cases

#### BR-1: new agents are choices in Add connector

| Case | Type | Env | Given | Steps | Expected |
| --- | --- | --- | --- | --- | --- |
| TC-1.1 | positive | local | A signed-in project admin; both new plugins are enabled | 1. Open Connections of the project 2. Open Add connector | Gemini CLI and GitHub Copilot CLI are each a choice with its logo and name |
| TC-1.2 | positive | mock | A signed-in project admin; mocked plugin list with both new plugins enabled | 1. Open Connections 2. Open Add connector 3. Pick Gemini CLI | The choice shows the Gemini CLI logo and name, and picking it opens its agent form |
| TC-1.3 | negative | local | A signed-in project admin; a platform admin has switched the Gemini CLI plugin off | 1. Open Connections of the project 2. Open Add connector | Gemini CLI is not a choice; GitHub Copilot CLI still is |

#### BR-2: both agents are cards in the setup step

| Case | Type | Env | Given | Steps | Expected |
| --- | --- | --- | --- | --- | --- |
| TC-2.1 | positive | local | A signed-in org admin in the project setup wizard; both new plugins are enabled | 1. Open the Agent step 2. Pick the Gemini CLI card | The card can be picked and its three credential choices show |
| TC-2.2 | positive | local | A signed-in org admin in the project setup wizard; both new plugins are enabled | 1. Open the Agent step 2. Pick the GitHub Copilot CLI card | The card can be picked and its two credential choices show |
| TC-2.3 | positive | mock | An owner in the setup wizard; mocked plugin list with both new plugins enabled | 1. Open the Agent step | With nothing picked, Gemini CLI and GitHub Copilot CLI are each a card and no field shows |
| TC-2.4 | negative | mock | An owner in the setup wizard; mocked plugin list without the GitHub Copilot CLI plugin | 1. Open the Agent step | There is a Gemini CLI card and no GitHub Copilot CLI card |

#### BR-3: Gemini's three credential choices

| Case | Type | Env | Given | Steps | Expected |
| --- | --- | --- | --- | --- | --- |
| TC-3.1 | positive | mock | A signed-in project admin on the Gemini CLI agent form | 1. Open Add connector 2. Pick Gemini CLI | The choices "API key", "Vertex AI" and "Sign-in file" are offered, "API key" is preselected, the value field is labelled "API key" with help "Create a key in Google AI Studio. Billed by Google to the project that owns the key. It is saved write-only and never shown again.", and there is no address field |
| TC-3.2 | positive | mock | A signed-in project admin on the Gemini CLI agent form | 1. Select "Vertex AI" | Only the Vertex AI field shows, labelled "Google Cloud API key" with help "Paste a Google Cloud API key that can use Vertex AI. Billed to the Google Cloud project that owns the key. It is saved write-only and never shown again."; the other choices' fields are gone, and there is no project ID or region field |
| TC-3.3 | positive | mock | A signed-in project admin on the Gemini CLI agent form | 1. Select "Sign-in file" | Only the "oauth_creds.json contents" field shows, with help "Paste the oauth_creds.json file Gemini CLI writes when you sign in with Google. It works only with a Gemini Code Assist Standard or Enterprise licence. Also add GOOGLE_CLOUD_PROJECT as a project variable. It is saved write-only and never shown again." |
| TC-3.4 | state | mock | A signed-in project admin on the Gemini CLI agent form with "Sign-in file" selected | 1. Select "API key" | Only the "API key" field shows; the sign-in file field is gone |
| TC-3.5 | boundary | mock | A signed-in project admin with a 390px wide viewport | 1. Open Add connector 2. Pick Gemini CLI | All three choices still show |
| TC-3.6 | positive | mock | An owner on the setup wizard Agent step | 1. Pick the Gemini CLI card | The same three choices show, "API key" preselected |

#### BR-4: saved agent stays and the credential is never shown

| Case | Type | Env | Given | Steps | Expected |
| --- | --- | --- | --- | --- | --- |
| TC-4.1 | positive | local | A signed-in project admin; Gemini CLI enabled | 1. Open Add connector and pick Gemini CLI 2. Enter a name and a fake API key 3. Press Save agent 4. Reload the page 5. Open the saved agent | The agent is listed after the reload; the key is shown nowhere and the field only says the credential is set |
| TC-4.2 | positive | local | A signed-in project admin; GitHub Copilot CLI enabled | 1. Open Add connector and pick GitHub Copilot CLI 2. Enter a name and a fake fine-grained token under "GitHub token" 3. Press Save agent 4. Reload the page 5. Open the saved agent | The agent is listed after the reload; the token is shown nowhere |

#### BR-5: Test connection results

| Case | Type | Env | Given | Steps | Expected |
| --- | --- | --- | --- | --- | --- |
| TC-5.1 | positive | mock | A signed-in project admin on the Gemini CLI agent form; the mocked test succeeds | 1. Open the agent form and select "API key" 2. Enter a key 3. Press Test connection | The existing success result of a connection test shows, not "Not checkable" |
| TC-5.2 | negative | mock | A signed-in project admin on the Gemini CLI agent form; the mocked test refuses the key | 1. Open the agent form and select "API key" 2. Enter a wrong key 3. Press Test connection | The existing refused-credential result shows, not "Not checkable" |
| TC-5.3 | positive | mock | A signed-in project admin on the GitHub Copilot CLI agent form; the mocked test succeeds | 1. Open the agent form and select "API endpoint and key" 2. Enter a public https address, a key and a model 3. Press Test connection | The existing success result shows, not "Not checkable" |
| TC-5.4 | negative | mock | A signed-in project admin on the GitHub Copilot CLI agent form; the mocked test cannot reach the address | 1. Open the agent form and select "API endpoint and key" 2. Enter a public https address, a key and a model 3. Press Test connection | The existing unreachable-address result shows |
| TC-5.5 | negative | mock | A signed-in project admin on the Gemini CLI agent form | 1. Open the agent form and select "Vertex AI" 2. Enter a key 3. Press Test connection | The result reads "Not checkable" |
| TC-5.6 | negative | mock | A signed-in project admin on the Gemini CLI agent form | 1. Open the agent form and select "Sign-in file" 2. Paste a usable fake sign-in file 3. Press Test connection | The result reads "Not checkable" |
| TC-5.7 | negative | mock | A signed-in project admin on the GitHub Copilot CLI agent form | 1. Open the agent form and select "GitHub token" 2. Enter a token 3. Press Test connection | The result reads "Not checkable" |

#### BR-6: models of the picked agent only

| Case | Type | Env | Given | Steps | Expected |
| --- | --- | --- | --- | --- | --- |
| TC-6.1 | positive | mock | A Gemini CLI agent with an API key; the mocked live list holds two Gemini models | 1. Open the agent form 2. Open the model field | The two listed Gemini models and "Gemini CLI default" are offered; no model of another agent is |
| TC-6.2 | positive | mock | A GitHub Copilot CLI agent with a GitHub token | 1. Open the agent form 2. Open the model field | claude-opus-5.5, claude-sonnet-5.5, claude-haiku-5.5, gpt-6.2-sol, gpt-6.2-astra and gemini-4-carbon and "GitHub Copilot CLI default" are offered, and no other model |
| TC-6.3 | positive | mock | A GitHub Copilot CLI agent with "API endpoint and key"; the mocked address lists models my-model-a and my-model-b | 1. Open the agent form 2. Open the model field | my-model-a and my-model-b are offered; the built-in Copilot names are not |
| TC-6.4 | positive | mock | A Gemini CLI agent form | 1. Type the model name my-typed-model 2. Press Save agent 3. Reopen the agent | The typed name is accepted and shown as the agent's model |

#### BR-7: effort levels of the spawner agent

| Case | Type | Env | Given | Steps | Expected |
| --- | --- | --- | --- | --- | --- |
| TC-7.1 | negative | mock | A signed-in project admin; the project has an agent of Gemini CLI | 1. Open the spawner form 2. Pick the Gemini CLI agent 3. Look at the Effort field | Effort is disabled and says "This agent has no effort setting; its default applies." |
| TC-7.2 | negative | mock | A signed-in project admin; the project has an agent of GitHub Copilot CLI | 1. Open the spawner form 2. Pick the GitHub Copilot CLI agent 3. Look at the Effort field | Effort is disabled and says "This agent has no effort setting; its default applies." |
| TC-7.3 | positive | mock | A signed-in project admin; the project has an agent of Claude Code | 1. Open the spawner form 2. Pick the Claude Code agent 3. Look at the Effort field | Effort is enabled and offers Claude Code's levels, low to max |
| TC-7.4 | state | mock | A signed-in project admin on the spawner form with a Claude Code agent and an effort level picked | 1. Change the agent to the Gemini CLI agent | Effort is disabled, offers no level and says "This agent has no effort setting; its default applies." |

#### BR-8: a spawner run with a new agent works

| Case | Type | Env | Given | Steps | Expected |
| --- | --- | --- | --- | --- | --- |
| TC-8.1 | positive | local | A project with a repository and a spawner naming a Gemini CLI agent with an API key | 1. Open the spawner 2. Press Run now 3. Open the new run | The run shows Gemini CLI as its agent, goes live, works on the project's repository and reaches done |
| TC-8.2 | positive | local | A project with a repository and a spawner naming a GitHub Copilot CLI agent with a GitHub token | 1. Open the spawner 2. Press Run now 3. Open the new run | The run shows GitHub Copilot CLI as its agent, works on the repository and reaches done |
| TC-8.3 | positive | local | A project with a spawner naming a GitHub Copilot CLI agent with "API endpoint and key" | 1. Open the spawner 2. Press Run now 3. Open the new run 4. Open the run log | The run reaches done, and its log shows the origin of the provider address |
| TC-8.4 | state | local | A project with a spawner naming a Gemini CLI agent; the fake run is set to ask a question | 1. Open the spawner 2. Press Run now 3. Open the new run | The run shows Gemini CLI and reaches needs you |

#### BR-9: live state and transcript

| Case | Type | Env | Given | Steps | Expected |
| --- | --- | --- | --- | --- | --- |
| TC-9.1 | positive | local | A running Gemini CLI run started by a member | 1. Open the run page | The live state shows, and the transcript shows messages and tool results as they arrive |
| TC-9.2 | positive | local | A running GitHub Copilot CLI run started by a member | 1. Open the run page | The live state shows, and the transcript shows messages and tool results |
| TC-9.3 | positive | mock | A mocked Gemini CLI run with its sample transcript | 1. Open the run page | The transcript shows a user message, agent text, a failed command, a file read, an edit with its diff, a new file and a closing message |
| TC-9.4 | positive | mock | A mocked GitHub Copilot CLI run with its sample transcript | 1. Open the run page | The transcript shows a user message, agent text, a failed command, a file read, an edit with its diff, a new file and a closing message |

#### BR-10: "not reported" activity line

| Case | Type | Env | Given | Steps | Expected |
| --- | --- | --- | --- | --- | --- |
| TC-10.1 | positive | mock | A member; a mocked run with tasks, subagents and background jobs all unsupported and no current task | 1. Open the run page 2. Look at the activity panel | It says "Activity is not reported by this agent" and not "No activity reported yet" |
| TC-10.2 | negative | mock | A member; a mocked run with all three unsupported and a current task | 1. Open the run page 2. Look at the activity panel | The current task shows; "Activity is not reported by this agent" does not |
| TC-10.3 | negative | mock | A member; a mocked run that reports subagents, with nothing reported so far | 1. Open the run page 2. Look at the activity panel | It says "No activity reported yet", not "Activity is not reported by this agent" |
| TC-10.4 | negative | mock | A member; a mocked run from before the activity feature | 1. Open the run page 2. Look at the activity panel | It says "No activity reported yet", not "Activity is not reported by this agent" |

#### BR-11: resume continues the earlier conversation

| Case | Type | Env | Given | Steps | Expected |
| --- | --- | --- | --- | --- | --- |
| TC-11.1 | state | local | A Gemini CLI run with a picked model and some transcript, stopped with Stop session | 1. Open the run page 2. Press Resume | The run shows "resuming", goes live again as Gemini CLI with the same model, the earlier transcript entries are still there, and the conversation goes on after them; no new run appears |
| TC-11.2 | state | local | A GitHub Copilot CLI run with a picked model and some transcript, stopped with Stop session | 1. Open the run page 2. Press Resume | The run shows "resuming", goes live again as GitHub Copilot CLI with the same model, the earlier transcript entries are still there, and the conversation goes on after them; no new run appears |
| TC-11.3 | state | local | A Gemini CLI run with some transcript, paused by the idle end while it needs you | 1. Open the run page 2. Press Resume | The run shows "resuming", goes live again as Gemini CLI with the same model, the earlier transcript entries are still there, and the conversation goes on after them; no new run appears |
| TC-11.4 | state | local | A GitHub Copilot CLI run with some transcript, paused by the idle end while it needs you | 1. Open the run page 2. Press Resume | The run shows "resuming", goes live again as GitHub Copilot CLI with the same model, the earlier transcript entries are still there, and the conversation goes on after them; no new run appears |

#### BR-13: /reply reaches the agent

| Case | Type | Env | Given | Steps | Expected |
| --- | --- | --- | --- | --- | --- |
| TC-13.1 | state | local | A Gemini CLI run of a ticket that is waiting with a question | 1. Comment "/reply use the second option" on the ticket 2. Open the run page | The run resumes, the agent receives "use the second option" and goes on working |
| TC-13.2 | state | local | A GitHub Copilot CLI run of a ticket that is waiting with a question | 1. Comment "/reply use the second option" on the ticket 2. Open the run page | The run resumes, the agent receives "use the second option" and goes on working |
| TC-13.3 | negative | local | A Gemini CLI run waiting with a question, idle, whose terminal a person has typed into since it started waiting | 1. Comment "/reply use the second option" on the ticket 2. Open the run page | The reply is refused: the run does not go on with it, and the ticket gets a comment saying the reply failed |

#### BR-14: refused or missing credential, no fallback

| Case | Type | Env | Given | Steps | Expected |
| --- | --- | --- | --- | --- | --- |
| TC-14.1 | negative | local | A project with a Gemini CLI agent that has no credential set, and a spawner naming it | 1. Press Run now on the spawner 2. Open the run | The run is shown as failed at start, never as working |
| TC-14.2 | negative | local | A project with a GitHub code connection (so a repository token exists) with a GitHub Copilot CLI agent that has no credential set, and a spawner naming it | 1. Press Run now on the spawner 2. Open the run | The run is shown as failed at start, never as working |

#### BR-15: the credential is never shown

| Case | Type | Env | Given | Steps | Expected |
| --- | --- | --- | --- | --- | --- |
| TC-15.1 | negative | local | A finished Gemini CLI run whose fake pod printed the agent's fake API key in its output, activity and a ticket comment | 1. Open the run page 2. Read the transcript | The transcript does not show the key |
| TC-15.2 | negative | local | A finished Gemini CLI run whose fake pod printed the agent's fake API key in its output, activity and a ticket comment | 1. Open the run page 2. Open the run log | The log does not show the key |
| TC-15.3 | negative | local | A finished Gemini CLI run whose fake pod printed the agent's fake API key in its output, activity and a ticket comment | 1. Open the run page 2. Look at the activity panel | The activity panel does not show the key |
| TC-15.4 | negative | local | A finished Gemini CLI run whose fake pod printed the agent's fake API key in its output, activity and a ticket comment | 1. Open the run's ticket 2. Read the comments | The ticket comment posted for the run does not show the key |

#### BR-16: member and viewer cannot manage these agents

| Case | Type | Env | Given | Steps | Expected |
| --- | --- | --- | --- | --- | --- |
| TC-16.1 | permission | local | A signed-in member of a project that has a Gemini CLI agent and a GitHub Copilot CLI agent | 1. Open the Connections URL of the project | The no-access page shows: neither agent is listed, and there is no control to add or change one |
| TC-16.2 | permission | local | A signed-in viewer of a project that has a Gemini CLI agent and a GitHub Copilot CLI agent | 1. Open the Connections URL of the project | The no-access page shows: neither agent is listed, and there is no control to add or change one |
| TC-16.3 | permission | local | A signed-in owner; both new plugins are enabled and the project has a Gemini CLI agent | 1. Open Connections of the project 2. Open the agent 3. Open Add connector | The agent is listed and can be changed, and Gemini CLI and GitHub Copilot CLI can be added |
| TC-16.4 | permission | local | A signed-in org admin; both new plugins are enabled and the project has a Gemini CLI agent | 1. Open Connections of the project 2. Open the agent 3. Open Add connector | The agent is listed and can be changed, and Gemini CLI and GitHub Copilot CLI can be added |
| TC-16.5 | permission | local | A signed-in project admin (no org-wide role); both new plugins are enabled and the project has a Gemini CLI agent | 1. Open Connections of the project 2. Open the agent 3. Open Add connector | The agent is listed and can be changed, and Gemini CLI and GitHub Copilot CLI can be added |

#### BR-17: plugin switched off

| Case | Type | Env | Given | Steps | Expected |
| --- | --- | --- | --- | --- | --- |
| TC-17.1 | state | local | A signed-in platform admin; the Gemini CLI plugin is enabled | 1. Open the platform Plugins page 2. Switch the Gemini CLI plugin off 3. As a project admin, open Add connector | Gemini CLI is no longer a choice |
| TC-17.2 | state | local | A signed-in org admin; the Gemini CLI plugin is enabled | 1. Open the organization Plugins page 2. Switch the Gemini CLI plugin off 3. As a project admin, open Add connector | Gemini CLI is no longer a choice |
| TC-17.3 | negative | local | A spawner naming a Gemini CLI agent; the Gemini CLI plugin has been switched off | 1. Press Run now on the spawner 2. Open the new run | The run fails and never goes live |
| TC-17.4 | state | local | A Gemini CLI run started and then stopped; the Gemini CLI plugin has been switched off since | 1. Open the run page 2. Press Resume | The run resumes and goes live again |

#### BR-18: the guide follows the selected choice

| Case | Type | Env | Given | Steps | Expected |
| --- | --- | --- | --- | --- | --- |
| TC-18.1 | positive | local | A signed-in project admin on the Gemini CLI agent form | 1. Select "API key" 2. Press "Read the setup guide" | The setup guide for Gemini CLI "API key" opens, not that of another choice |
| TC-18.2 | positive | local | A signed-in project admin on the Gemini CLI agent form | 1. Select "Vertex AI" 2. Press "Read the setup guide" | The setup guide for Gemini CLI "Vertex AI" opens, not that of another choice |
| TC-18.3 | positive | local | A signed-in project admin on the Gemini CLI agent form | 1. Select "Sign-in file" 2. Press "Read the setup guide" | The setup guide for Gemini CLI "Sign-in file" opens, not that of another choice |
| TC-18.4 | positive | local | A signed-in project admin on the GitHub Copilot CLI agent form | 1. Select "GitHub token" 2. Press "Read the setup guide" | The setup guide for GitHub Copilot CLI "GitHub token" opens, not that of another choice |
| TC-18.5 | positive | local | A signed-in project admin on the GitHub Copilot CLI agent form | 1. Select "API endpoint and key" 2. Press "Read the setup guide" | The setup guide for GitHub Copilot CLI "API endpoint and key" opens, not that of another choice |
| TC-18.6 | state | mock | A signed-in project admin on the Gemini CLI agent form | 1. Press "Read the setup guide" with "API key" selected 2. Close the guide 3. Select "Vertex AI" 4. Press "Read the setup guide" | The second guide opened is the Vertex AI one, not the API key one |

#### BR-19: what every guide says

| Case | Type | Env | Given | Steps | Expected |
| --- | --- | --- | --- | --- | --- |
| TC-19.1 | positive | local | A signed-in project admin on the Gemini CLI agent form with "API key" selected | 1. Press "Read the setup guide" 2. Read the guide | It says where to create each value, which plan or permission it needs, how it is billed and the common errors, and it links the vendor's docs with the date checked |
| TC-19.2 | positive | local | A signed-in project admin on the Gemini CLI agent form with "Vertex AI" selected | 1. Press "Read the setup guide" 2. Read the guide | It says where to create each value, which plan or permission it needs, how it is billed and the common errors, and it links the vendor's docs with the date checked |
| TC-19.3 | positive | local | A signed-in project admin on the Gemini CLI agent form with "Sign-in file" selected | 1. Press "Read the setup guide" 2. Read the guide | It says where to create each value, which plan or permission it needs, how it is billed and the common errors, and it links the vendor's docs with the date checked |
| TC-19.4 | positive | local | A signed-in project admin on the GitHub Copilot CLI agent form with "GitHub token" selected | 1. Press "Read the setup guide" 2. Read the guide | It says where to create each value, which plan or permission it needs, how it is billed and the common errors, and it links the vendor's docs with the date checked |
| TC-19.5 | positive | local | A signed-in project admin on the GitHub Copilot CLI agent form with "API endpoint and key" selected | 1. Press "Read the setup guide" 2. Read the guide | It says where to create each value, which plan or permission it needs, how it is billed and the common errors, and it links the vendor's docs with the date checked |

#### BR-20: no Coming soon in the Agent step

| Case | Type | Env | Given | Steps | Expected |
| --- | --- | --- | --- | --- | --- |
| TC-20.1 | positive | mock | An owner in the setup wizard; mocked plugin list with all agents enabled | 1. Open the Agent step of project setup | Only agent cards that can be picked show; the Agent step has no chip and no "Coming soon" text |
| TC-20.2 | boundary | mock | An owner in the setup wizard; no agent plugin is enabled | 1. Open the Agent step of project setup | "No agents are enabled for this organization. Ask an organization admin." shows with nothing under it: no card, no chip, no "Coming soon" text in the step |

#### BR-21: partial activity

| Case | Type | Env | Given | Steps | Expected |
| --- | --- | --- | --- | --- | --- |
| TC-21.1 | positive | mock | A member; a mocked run that reports subagents only and has two subagent items | 1. Open the run page 2. Look at the activity panel | The two subagent items show; there is no note about tasks or background jobs and no 0 for them |
| TC-21.2 | positive | mock | A member; a mocked run that reports tasks and subagents, not background jobs, with items of both | 1. Open the run page 2. Look at the activity panel | The task and subagent items show; there is no note and no 0 for background jobs |

#### BR-22: Gemini guides warn a run can stay working

| Case | Type | Env | Given | Steps | Expected |
| --- | --- | --- | --- | --- | --- |
| TC-22.1 | positive | local | A signed-in project admin on the Gemini CLI agent form with "API key" selected | 1. Press "Read the setup guide" 2. Read the guide | It says that a used-up quota, an overloaded service or a wrong model name can leave a run showing as working, and to check the run's terminal |
| TC-22.2 | positive | local | A signed-in project admin on the Gemini CLI agent form with "Vertex AI" selected | 1. Press "Read the setup guide" 2. Read the guide | It says that a used-up quota, an overloaded service or a wrong model name can leave a run showing as working, and to check the run's terminal |
| TC-22.3 | positive | local | A signed-in project admin on the Gemini CLI agent form with "Sign-in file" selected | 1. Press "Read the setup guide" 2. Read the guide | It says that a used-up quota, an overloaded service or a wrong model name can leave a run showing as working, and to check the run's terminal; it says the same of a sign-in withdrawn during a run |

#### BR-23: Copilot's two choices

| Case | Type | Env | Given | Steps | Expected |
| --- | --- | --- | --- | --- | --- |
| TC-23.1 | positive | mock | A signed-in project admin on Add connector | 1. Pick GitHub Copilot CLI | Exactly "GitHub token" and "API endpoint and key" are offered, "GitHub token" is preselected with value label "GitHub token", and there is no address field |
| TC-23.2 | positive | mock | A signed-in project admin on the GitHub Copilot CLI agent form | 1. Select "API endpoint and key" | The address field shows with help "Must be an OpenAI-compatible chat-completions endpoint on public https. The model must support tool calling and streaming.", and the key field is labelled "API key" |
| TC-23.3 | state | mock | A signed-in project admin on the GitHub Copilot CLI agent form with "API endpoint and key" selected | 1. Select "GitHub token" | The address field is gone |
| TC-23.4 | positive | mock | An owner on the setup wizard Agent step | 1. Pick the GitHub Copilot CLI card 2. Select "API endpoint and key" | The two choices are offered and the address field shows only after the second is selected |

#### BR-25: own-provider fields are required

| Case | Type | Env | Given | Steps | Expected |
| --- | --- | --- | --- | --- | --- |
| TC-25.1 | negative | local | A signed-in project admin on the GitHub Copilot CLI agent form with "API endpoint and key" selected | 1. Enter a key and a model; leave the address empty 2. Press Save agent 3. Reload Connections | Saving is refused with an error on the address field, and no new agent is listed |
| TC-25.2 | negative | local | A signed-in project admin on the GitHub Copilot CLI agent form with "API endpoint and key" selected | 1. Enter https://models.example.com/v1 and a model; leave the key empty 2. Press Save agent 3. Reload Connections | Saving is refused with an error on the key field, and no new agent is listed |
| TC-25.3 | negative | local | A signed-in project admin on the GitHub Copilot CLI agent form with "API endpoint and key" selected | 1. Enter the address http://models.example.com/v1, a key and a model 2. Press Save agent 3. Reload Connections | Saving is refused with an error on the address field, and no new agent is listed |
| TC-25.4 | negative | local | A signed-in project admin on the GitHub Copilot CLI agent form with "API endpoint and key" selected | 1. Enter the address https://10.0.0.5/v1, a key and a model 2. Press Save agent 3. Reload Connections | Saving is refused with an error on the address field, and no new agent is listed |
| TC-25.5 | negative | mock | A signed-in project admin on the GitHub Copilot CLI agent form with "API endpoint and key" selected | 1. Enter a public https address and a key; leave the model empty 2. Press Save agent | Saving is refused with an error on the model field, and no agent is added |
| TC-25.6 | positive | local | A signed-in project admin on the GitHub Copilot CLI agent form with "API endpoint and key" selected | 1. Enter https://models.example.com/v1, a key and the model my-model 2. Press Save agent 3. Reload Connections | The agent is saved and listed |

#### BR-26: unusable sign-in file is refused

| Case | Type | Env | Given | Steps | Expected |
| --- | --- | --- | --- | --- | --- |
| TC-26.1 | negative | local | A signed-in project admin on the Gemini CLI agent form with "Sign-in file" selected; the credential broker is on | 1. Paste a fake oauth_creds.json with no refresh token 2. Press Save agent 3. Reload Connections | The credential field shows "A run cannot use this file. Paste the whole oauth_creds.json file from a Google sign-in; it must include a refresh token."; the agent is listed as Needs credential and has no stored credential, and no part of the file is shown |
| TC-26.2 | negative | local | A signed-in project admin on the Gemini CLI agent form with "Sign-in file" selected; the credential broker is on | 1. Paste the text "not a sign-in file" 2. Press Save agent 3. Reload Connections | Saving is refused with an error on the credential field; the agent is listed as Needs credential and has no stored credential, and no part of the file is shown |
| TC-26.3 | positive | local | A signed-in project admin on the Gemini CLI agent form with "Sign-in file" selected; the credential broker is on | 1. Paste a usable fake oauth_creds.json with a refresh token 2. Press Save agent 3. Reload Connections | The agent is saved and listed; the file is not shown |
| TC-26.4 | boundary | local | A signed-in project admin on the Gemini CLI agent form with "Sign-in file" selected; the credential broker is on | 1. Paste a usable fake file of exactly 65,536 bytes 2. Press Save agent 3. Reload Connections | The agent is saved and listed |
| TC-26.5 | boundary | local | A signed-in project admin on the Gemini CLI agent form with "Sign-in file" selected; the credential broker is on | 1. Paste an otherwise usable fake file of 65,537 bytes 2. Press Save agent 3. Reload Connections | Saving is refused with an error on the credential field; the agent is listed as Needs credential and has no stored credential, and no part of the file is shown |

#### BR-27: sign-in file licences

| Case | Type | Env | Given | Steps | Expected |
| --- | --- | --- | --- | --- | --- |
| TC-27.1 | positive | local | A signed-in project admin on the Gemini CLI agent form with "Sign-in file" selected | 1. Press "Read the setup guide" 2. Read the guide | It says only Code Assist Standard or Enterprise licences work and that free, AI Pro and AI Ultra accounts do not |

#### BR-28: GitHub token ownership

| Case | Type | Env | Given | Steps | Expected |
| --- | --- | --- | --- | --- | --- |
| TC-28.1 | positive | local | A signed-in project admin on the GitHub Copilot CLI agent form with "GitHub token" selected | 1. Press "Read the setup guide" 2. Read the guide | It says the token belongs to one person, that all the project's runs use that person's Copilot plan, and that classic tokens do not work |

#### BR-29: the project ID variable

| Case | Type | Env | Given | Steps | Expected |
| --- | --- | --- | --- | --- | --- |
| TC-29.1 | positive | local | A signed-in project admin on the Gemini CLI agent form with "Sign-in file" selected | 1. Press "Read the setup guide" 2. Read the guide | It says to set GOOGLE_CLOUD_PROJECT as a project variable to the licence's Google Cloud project ID |

#### BR-30: sign-in renewal on long runs

Not e2e: it needs a token to expire (about an hour) and Google's token host, which tests may not call; proved by unit, integration and broker gate (spec ## Testing).

#### BR-31: clashing project variable

| Case | Type | Env | Given | Steps | Expected |
| --- | --- | --- | --- | --- | --- |
| TC-31.1 | negative | local | A project with the variable GEMINI_API_KEY set to a fake value, and a spawner naming a Gemini CLI agent with "API key" | 1. Press Run now on the spawner 2. Open the run | The run fails at start and the reason names GEMINI_API_KEY; the variable's value shows nowhere |
| TC-31.2 | negative | local | A project with the variable GOOGLE_API_KEY set to a fake value, and a spawner naming a Gemini CLI agent with "Vertex AI" | 1. Press Run now on the spawner 2. Open the run | The run fails at start and the reason names GOOGLE_API_KEY; the variable's value shows nowhere |
| TC-31.3 | negative | local | A project with the variable COPILOT_GITHUB_TOKEN set to a fake value, and a spawner naming a GitHub Copilot CLI agent with "GitHub token" | 1. Press Run now on the spawner 2. Open the run | The run fails at start and the reason names COPILOT_GITHUB_TOKEN; the variable's value shows nowhere |
| TC-31.4 | negative | local | A project with the variable COPILOT_PROVIDER_API_KEY set to a fake value, and a spawner naming a GitHub Copilot CLI agent with "API endpoint and key" | 1. Press Run now on the spawner 2. Open the run | The run fails at start and the reason names COPILOT_PROVIDER_API_KEY; the variable's value shows nowhere |
| TC-31.5 | boundary | local | A project with the variable GOOGLE_API_KEY set to a fake value, and a spawner naming a Gemini CLI agent with "API key" | 1. Press Run now on the spawner 2. Open the run | The run starts: no clash is reported, because this choice does not use that variable |

#### BR-32: only the own agent without permission

| Case | Type | Env | Given | Steps | Expected |
| --- | --- | --- | --- | --- | --- |
| TC-32.1 | permission | mock | A person who holds project:create, agent:read, project:read and secret:update but not agent:update; the project has a Claude Code agent; the mocked plugin list has several agents enabled | 1. Open the Agent step of project setup 2. Wait for the project's plugin list to load | Only the Claude Code card shows, with the provider fixed and the saved credential shown as set; there is no OpenAI Codex, OpenCode, Gemini CLI or GitHub Copilot CLI card or chip |
| TC-32.2 | permission | mock | A person who holds project:create, agent:read, project:read and agent:update but not secret:update; the project has a Claude Code agent; the mocked plugin list has several agents enabled | 1. Open the Agent step of project setup 2. Wait for the project's plugin list to load | Only the Claude Code card shows, with the provider fixed and the saved credential shown as set; there is no OpenAI Codex, OpenCode, Gemini CLI or GitHub Copilot CLI card or chip |
| TC-32.3 | permission | mock | A person who holds project:create, agent:read, project:read, agent:update and secret:update; the project has a Claude Code agent; the mocked plugin list has several agents enabled | 1. Open the Agent step of project setup 2. Wait for the project's plugin list to load | Every enabled agent shows as a card |

### Open questions

- Q1 (BR-5, TC-5.1 to TC-5.4): no source gives the words of the existing connection test results. Until answered, the cases assert the kind of result (success, refused, unreachable) and that it is not "Not checkable".
- Q2 (BR-25, TC-25.1 to TC-25.5): no source gives the error text of each field. Until answered, the cases assert that an error shows on that field and nothing is saved.
- Q3 (BR-26, TC-26.2, TC-26.5): the sources give one refusal message, for a file a run cannot use, and none for text that is not JSON or a file over 64 KiB. Until answered, the cases assert a refusal on the credential field.
- Q4 (BR-26, TC-26.1): the refusal on save applies only with the credential broker on (ADR-0111, spec ## Testing). Is it on in the local e2e stack? Until answered, the case states it under Given.
- Q5 (BR-14, TC-14.1, TC-14.2): no source says how a person gets an agent with no credential through the UI, or gives the failure reason shown. Until answered, the cases start from such an agent and assert a failed run.
- Q6 (BR-17, TC-17.3): no source gives the reason text a person sees when the plugin is off (ADR-0114 names only the failure code). Until answered, the case asserts that the run fails.
- Q7 (BR-13, TC-13.3): no source gives the wording of the failed-reply comment. Until answered, the case asserts only that a comment says the reply failed.
