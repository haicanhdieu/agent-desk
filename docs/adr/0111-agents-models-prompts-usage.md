# 0111. Agents, models, prompts and usage

- Status: Accepted
- Last verified: 2026-12-26 against 91b2c371 plus the two-line default change; the prompt templates per trigger type on 2026-12-29 with the #750 change; the project-wide limit columns re-checked against 95936ad6; the refusal of a provider that is not installed on 2026-12-30 with the #752 change; the Gemini CLI agent (Agent plugins, known gaps) on 2026-12-31 with the #752 change, by reading the code; tested against fake hosts only, not checked with a real account
- Replaces: ADR-0026, ADR-0040, ADR-0041, ADR-0048 (old numbers, for search)

## Scope

Agent plugins, agent configurations, prompts and effort, and usage and price estimates. Credential storage and the run pod are in [0107](0107-run-sandbox-and-secrets.md), the transcript channel in [0110](0110-live-view-terminal-sse-transcript.md), skills in [0112](0112-skills-store-and-writes.md).

## Access

| Surface                                                 | Permission                       | Level    | Tenant data                               |
| ------------------------------------------------------- | -------------------------------- | -------- | ----------------------------------------- |
| Agent list, get, models                                 | `agent:read`                     | project  | agent rows; `models` reads the credential |
| Agent create, update, delete, set default, test, limits | `agent:update`                   | project  | agent and project rows                    |
| Save agent credential and API address                   | `secret:update`                  | project  | agent row, its Secret                     |
| Spawners (rules) and prompt preview, Run now            | `rule:read/create/update/delete` | project  | rules, platform template                  |
| Platform prompt templates and preview                   | `platform-setting:read/update`   | platform | none (platform text)                      |

The project's prompt preview reads the template of the asked trigger type and fills in that project's repository (`apps/api/src/rules/rules.service.ts`).

The source of truth is `packages/contracts/src/route-access.ts`.

## Decision

### Agent plugins

- An agent is a plugin ([0105](0105-provider-plugins-and-connections.md)): `claude`, `codex`, `opencode` and `gemini-cli`, packages `plugins/claude-agent`, `plugins/codex-agent`, `plugins/opencode-agent` and `plugins/gemini-cli-agent`, each with its own `runner/` folder. There is no kind enum: an agent's `provider` is the plugin's manifest id, a string, and code looks the package up with `AgentRegistry.get(id)`. The api registry holds the ones named in `PROVIDER_PLUGINS`. `packages/core/src/agents/registry.ts`, `packages/core/src/providers/builtin.ts`, `plugins/claude-agent/runner`, `plugins/codex-agent/runner`, `plugins/opencode-agent/runner`, `plugins/gemini-cli-agent/runner`
- The runner folder owns everything CLI-specific: the managed config, the hook that turns CLI events into status lines, the transcript and activity mappers, `commands.sh` (launch) and `prepare.sh`. The image keeps only neutral code (`agents/activity-line.mjs`, `agents/endpoint-guard.mjs`). What an agent reports as activity is declared by the mapper's capabilities: Claude and OpenCode report tasks, subagents and background jobs; Codex and Gemini CLI report subagents only (their tasks and background are `unsupported`). `plugins/*-agent/runner/activity.mjs`, `images/runner/agents/activity-line.mjs`
- The manifest `capabilities` say what an agent accepts: credential types, API address, max turns, optional credential, optional model, effort levels, built-in model names. UI and API MUST follow them, and the web reads them from the effective plugin list, not from a constant. `packages/plugin-sdk/src/agent.ts`, `apps/api/src/plugins/plugins.service.ts`
- The plugin runtime owns the model list, the credential env name, the launch env, the connection check and its pod access (`podAccess`). Codex takes no API address. OpenCode requires one for an `api_key` credential and refuses one for `auth_json`. A pasted `auth_json` file is a JSON object of at most 64 KiB, or a non-empty list of objects where the plugin declares `acceptsList` on the type (OpenCode). Where the type declares `checkedOnSave` (OpenCode, Gemini CLI) and the credential broker is on, a file for which `podAccess` gives nothing, or an answer over the limits of `PodAccessSchema`, is refused on save (422 `/value`), because every run with it would fail at start; Codex does not declare it, so a Codex file the broker cannot serve is still saved and fails at start. `packages/plugin-sdk/src/agent.ts`, `plugins/opencode-agent/src/adapter.ts`, `plugins/opencode-agent/src/manifest.ts`, `apps/api/src/agents/agents.service.ts`
- The agent credential reaches the model API through the credential broker, not through the pod. With the broker on, the runtime's `podAccess` turns the stored credential and the API address into one route to the API host plus the env variable that holds its placeholder: Claude takes an `api_key` or an `oauth_token` (to `api.anthropic.com`, or the host of a custom address), Codex an `api_key` (to `api.openai.com`, or the custom host), OpenCode an `api_key` only with a custom address, Gemini CLI an `api_key` (to the Gemini API) or an `oauth_token` (a Google Cloud API key, to Vertex AI). A sign-in file (Codex, OpenCode, Gemini CLI) is rebuilt for the pod with placeholders and no stored refresh token ([0107](0107-run-sandbox-and-secrets.md)); a credential that gets no pod access stops the start (`AgentPodAccessMissing`, [0107](0107-run-sandbox-and-secrets.md)). The worker reads the credential at each pod start and puts the real value in the run's grant only ([0107](0107-run-sandbox-and-secrets.md)). `plugins/claude-agent/src/pod-access.ts`, `plugins/codex-agent/src/pod-access.ts`, `plugins/opencode-agent/src/pod-access.ts`, `plugins/gemini-cli-agent/src/pod-access.ts`, `apps/worker/src/activities/run.activities.impl.ts`
- Sign-in files. A credential type says `signInFile` and, once the broker gate proves it, `brokerVerified`. The runtime gives its expiry (`signInExpiresAt`) and a new file from the vendor (`refreshSignIn`); the worker refreshes it, the pod never does ([0107](0107-run-sandbox-and-secrets.md)). In production with the broker on, a run with a sign-in type that is not `brokerVerified` is refused (`SignInNotVerified`) unless `RUN_ALLOW_UNVERIFIED_SIGNIN` is set, and the plugin list marks it `runsRefused` so the web disables it. Every built-in sign-in type is verified. OpenCode takes a ChatGPT sign-in and API keys for OpenAI, Anthropic and OpenRouter from its file; another active login stops the start. `packages/plugin-sdk/src/agent.ts`, `apps/api/src/plugins/plugins.service.ts`, `apps/worker/src/activities/run.activities.impl.ts`
- Claude, Codex and Gemini CLI get the model as a CLI flag. OpenCode has no flag, so `prepare.sh` writes it to the OpenCode config file. `plugins/opencode-agent/runner/prepare.sh`
- Codex with a key or a sign-in file runs with its own provider entry at the same address with WebSockets off, because the broker refuses upgrades. An OpenCode resume that carries a reply runs `opencode mini`, which sends it; the full TUI only fills the input box. `plugins/codex-agent/runner/commands.sh`, `plugins/opencode-agent/runner/commands.sh`
- Gemini CLI takes an API key, a Google Cloud API key for Vertex AI (`oauth_token`) or a Google sign-in file (`auth_json`, which needs the project variable `GOOGLE_CLOUD_PROJECT` for a Code Assist licence). It has no API address, no effort levels and no prices, and an empty model leaves the CLI's own choice. Only an API key asks the Gemini API for the live model list and connection check; the other choices get the built-in names and are not checkable. It was tested against fake Google hosts only and is not checked with a real account. `plugins/gemini-cli-agent/src/manifest.ts`, `plugins/gemini-cli-agent/src/adapter.ts`, `plugins/gemini-cli-agent/src/models.ts`, `plugins/gemini-cli-agent/runner/commands.sh`
- A Gemini CLI run starts under a random session id that `prepare.sh` saves in `$HOME/.agentdesk/agent-session-id`. A resume reopens exactly that id, never the latest session, and does not send the run's prompt again. A missing or invalid saved id ends the pod with "resume failed (no saved session)", exit 79. `plugins/gemini-cli-agent/runner/prepare.sh`, `plugins/gemini-cli-agent/runner/commands.sh`
- An API address MUST be public `https` with no credentials, query or fragment. `packages/contracts/src/schemas/agents.ts`
- The API's outbound calls for model lists and connection checks MUST go through `guardedGetJson`: https only, no localhost or blocked IPs (checked again at connect time), no redirects, 5 s, 1 MB. `packages/core/src/net/guarded-http.ts`
- Upstream bodies and credentials MUST NOT reach errors or logs. `apps/api/src/agents/agents.service.ts`
- A credential is used only while the address stored with it in the Secret equals the agent's address. Changing the address clears the credential first, and the same save carries the new one. `packages/core/src/secrets/credential-secret.ts`, `apps/api/src/agents/agents.service.ts`
- A live model list is cached for 60 s in the api process, keyed by org, agent, credential version (`credential_updated_at`) and API address, at most 500 entries; fallback answers are never cached. A cache miss still reads the stored credential and needs `agent:read`. `apps/api/src/agents/models-cache.ts`, `apps/api/src/agents/agents.service.ts`
- `AGENT_MODELS_SOURCE` is `live` (default) or `builtin`. `packages/core/src/config.ts`

### Configs

- A project holds several named agent configurations. Names are unique per project (case-insensitive) and the provider cannot change after create. `apps/api/src/agents/agents.service.ts`
- Exactly one is the default: a partial unique index allows at most one, the service keeps at least one. Writers lock the project row first. `packages/db/migrations/0047_agent_configs.sql`
- A spawner (command or schedule, [0106](0106-ticket-intake-and-triggers.md)) may name an agent; otherwise the project default applies. A firing freezes agent id, agent name, model (spawner model, else agent model) and effort on the run. `packages/core/src/intake/process-ticket-event.ts`, `packages/core/src/intake/process-spawner-firing.ts`
- The agent's address, credential and max turns are read when the pod starts or resumes, not frozen. `apps/worker/src/activities/run.activities.impl.ts`
- Run time limit, paused keep, finished keep, idle end, automatic resumes, the kept finished-run count (`kept_done_sessions_max`) and Auto requeue (`auto_requeue`) are project-wide columns on `projects`. Max turns is per agent. The old limit columns on `agents` are unread. `apps/api/src/agents/agents.service.ts`
- Delete is refused (409) for the only agent, the default, an agent a spawner names, or one used by a run that is not final or has a kept session. The spawner refusal says how many spawners name it and lists up to five, a command spawner by its command and a schedule spawner by its name. Old runs keep the frozen name. `apps/api/src/agents/blocking-runs.ts`, `apps/api/src/agents/agents.service.ts`
- An id no installed plugin carries is refused 422 on `/provider`. `apps/api/src/agents/agents.service.ts`, `apps/api/src/agents/provider-pipe.ts`

### Prompts

- A spawner binds exactly one of a skill or a custom prompt (at most 4000 characters). `reply` is a reserved command. `packages/contracts/src/schemas/rules.ts`, `packages/db/migrations/0012_rule_custom_prompt.sql`
- The prompt is one first line (the skill line, or the custom text) followed by the platform template of the spawner's trigger type. Custom text replaces only that first line; the system lines come last. `packages/core/src/router/prompt.ts`
- There is one template per trigger type, chosen by the trigger type and never by the trigger source: `ticket-execution` for `command`, `schedule-execution` for `schedule`. A run with no ticket (a schedule firing or Run now) has the schedule one. `packages/contracts/src/schemas/prompt-templates.ts`, `packages/core/src/prompt-template-store.ts`, `packages/core/src/intake/process-spawner-firing.ts`
- Template placeholders are filled in one pass with one-line values, so ticket text cannot add lines or placeholders. The prompt MUST reach the runner as data (env), never through a shell string. `packages/core/src/router/prompt.ts`
- Duplicate active runs on a ticket are detected by spawner id for custom prompts and by skill name for skill spawners. `packages/core/src/router/route-event.ts`
- The built prompt is stored once per run as `final_prompt`, redacted. `apps/worker/src/activities/run.activities.impl.ts`
- A platform admin may replace either template. Each is one row per purpose in `platform_prompt_templates` (no `org_id`, no RLS); with no row the built-in default is in force. A template is not blank and at most 8000 characters, and MUST NOT hold secrets or tenant data. `ticket-execution` MUST keep `{{ticket_url}}`, `{{repository}}` and `{{user_args}}`; `schedule-execution` MUST keep `{{repository}}` and is refused with `{{ticket_url}}` or `{{user_args}}`. Save and preview check this. `packages/contracts/src/schemas/prompt-templates.ts`, `packages/core/src/prompt-template-store.ts`, `apps/api/src/prompt-templates/prompt-templates.service.ts`
- Intake and the spawner firing store the template on every run (the saved one, else the built-in default), so a later save or a new built-in default changes only later runs. The worker renders that stored text, or the current built-in default of its kind when it is null. The built-in ticket default is the ticket line and the arguments line only; the built-in schedule default is the repository line only. `packages/contracts/src/schemas/prompt-templates.ts`, `packages/core/src/intake/process-ticket-event.ts`, `packages/core/src/intake/process-spawner-firing.ts`, `apps/worker/src/activities/run.activities.impl.ts`
- Audit entries for template changes hold the action, the purpose and the length, not the text. `apps/api/src/prompt-templates/prompt-templates.service.ts`, `apps/api/src/audit/platform-audit.service.ts`
- Effort is a closed list per agent plugin (Claude `low` to `max`, Codex `low` to `xhigh`, OpenCode and Gemini CLI none). The spawner save checks it, a firing freezes it, the worker checks it again and fails the run if the agent no longer accepts it. It is passed as `AGENT_EFFORT`. `apps/api/src/rules/rules.service.ts`, `plugins/claude-agent/src/manifest.ts`

### Usage

- A runner adapter may print `agentdesk: usage <base64>` lines, one per model call. Buckets are disjoint; reasoning tokens are a subset of output. The wire schema is strict, so a line cannot carry a price. `packages/contracts/src/schemas/usage.ts`
- At most 1000 base64 characters per line and 20000 ids per run. An entry holding a known secret is dropped. `apps/worker/src/activities/usage-store.ts`
- Entries are keyed `(run_id, source_id)`. Rates, price date, source and version are copied at first insert and MUST NOT be re-applied; a replay only raises token counters. `apps/worker/src/activities/usage-store.ts`
- Run usage is computed from those snapshots, never from the price tables. A run with unpriced entries, or at the id cap, is `partial`. `apps/api/src/runs/run-usage.ts`, `packages/core/src/usage/estimate.ts`
- Prices come from a `PriceSource` chosen by `MODEL_PRICES_SOURCE`: `litellm` (default), `fake` (refused in production) or `off`. `MODEL_PRICES_URL` overrides the URL and is operator config only. `packages/core/src/adapters/price-source/registry.ts`
- The LiteLLM fetch uses `guardedGetJson` (15 MB, 30 s). Rates must be 0 to 1000 USD per million tokens. `packages/core/src/adapters/price-source/litellm.ts`
- A sync is rejected, keeping the current version, when no record matches, the count drops over 20 percent, or over 5 percent of shared models move more than 5x. The last two are skipped on the first version and after a source change. `packages/core/src/price-catalog/guards.ts`
- `price-sync` runs every 6 hours and once when the schedule is created. Price tables have no `org_id` and no RLS; rates are never updated or deleted. `apps/worker/src/schedules.ts`, `packages/core/src/price-catalog/store.ts`

## Why

Plugins keep provider detail out of the rest of the code. The guarded fetch and the address binding stop the API sending a saved credential to a private or unintended host. Snapshots keep a finished run reproducible: its prompt and cost do not change when a template or a price does.

## Consequences and known gaps

- Cost is an estimate. Tiered and batch rates are ignored, and the worker reuses a price version for up to 5 minutes.
- OpenCode's todo list is read only because its managed config sets `experimental.todo`, a flag of the pinned CLI version that is awaiting the owner's approval. `plugins/opencode-agent/runner/managed-config.json`
- The recorded activity fixtures of Codex and OpenCode are hand-written to each CLI's documented shapes, and Gemini CLI's were recorded against fake hosts; neither is from a run with a real account ([recapture-activity-fixtures.md](../runbooks/recapture-activity-fixtures.md)).
- Only the Claude plugin manifest declares a price provider (`pricing.provider`), so Codex, OpenCode and Gemini CLI usage is never priced. The Codex runner prints no usage lines at all.
- A Codex `auth_json` file that the broker cannot serve (for example one with no refresh token) is still saved, and runs with it fail at start: only OpenCode declares `checkedOnSave`. `plugins/codex-agent/src/manifest.ts`
- A spawner's model is not checked against the plugin of the agent the spawner runs with.
- A Gemini CLI resume always reopens the session id the run started with. `/clear` in the terminal was not tried; a resume after it is expected to reopen the conversation from before it. `plugins/gemini-cli-agent/runner/commands.sh`, `plugins/gemini-cli-agent/test/fixtures/spike.json`
- Gemini CLI sends the prompt of a resume without waiting for the saved history to load, and with a large session log (1.75 MB and 5 MB in the recording) the history was left out. The before-agent hook waits 4 s once after a resume; that is a timing margin, not a guarantee. `plugins/gemini-cli-agent/runner/hook.mjs`, `plugins/gemini-cli-agent/test/fixtures/spike.json`
- A new agent needs a plugin package, a line in `builtin.ts` (core imports no other plugin package), a `runner/` folder with a `runner.json` that pins its CLI ([build-an-agent-plugin.md](../runbooks/build-an-agent-plugin.md)). Nothing in contracts or the web needs a new kind constant, but the plugin must be named in `PROVIDER_PLUGINS`, and a platform or org switch can turn it off ([0114](0114-plugin-availability.md)).

## Related

[0102](0102-tenancy-and-data-access.md), [0114](0114-plugin-availability.md), [0104](0104-access-control-rbac.md), [0106](0106-ticket-intake-and-triggers.md), [0107](0107-run-sandbox-and-secrets.md), [0108](0108-run-lifecycle.md), [0110](0110-live-view-terminal-sse-transcript.md), [0112](0112-skills-store-and-writes.md). Issues #122, #248, #277, #406.
