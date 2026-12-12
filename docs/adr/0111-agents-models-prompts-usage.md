# 0111. Agents, models, prompts and usage

- Status: Accepted
- Last verified: 2026-12-12 against fafedb82
- Replaces: ADR-0026, ADR-0040, ADR-0041, ADR-0048 (old numbers, for search)

## Scope

Agent kinds and adapters, agent configurations, prompts and effort, and usage and price estimates. Credential storage and the run pod are in [0107](0107-run-sandbox-and-secrets.md), the transcript channel in [0110](0110-live-view-terminal-sse-transcript.md), skills in [0112](0112-skills-store-and-writes.md).

## Access

| Surface                                                 | Permission                       | Level    | Tenant data                               |
| ------------------------------------------------------- | -------------------------------- | -------- | ----------------------------------------- |
| Agent list, get, models                                 | `agent:read`                     | project  | agent rows; `models` reads the credential |
| Agent create, update, delete, set default, test, limits | `agent:update`                   | project  | agent and project rows                    |
| Save agent credential and API address                   | `secret:update`                  | project  | agent row, its Secret                     |
| Rules and prompt preview                                | `rule:read/create/update/delete` | project  | rules, platform template                  |
| Platform prompt templates and preview                   | `platform-setting:read/update`   | platform | none (platform text)                      |

The source of truth is `packages/contracts/src/route-access.ts`.

## Decision

### Adapters

- Agent kinds are `claude`, `codex` and `opencode`. Each MUST have an adapter looked up with `agentAdapterFor(kind)`, a capability row and a runner folder. `packages/core/src/adapters/agents/registry.ts`, `images/runner/agents`
- Capability flags say what a kind accepts: credential types, API address, max turns, optional credential, optional model, effort levels, built-in model names. UI and API MUST follow them. `packages/contracts/src/agent-kinds.ts`
- The adapter owns the model list, the credential env name, the launch env and the connection check. Codex takes no API address. OpenCode requires one for an `api_key` credential and refuses one for `auth_json`. `packages/core/src/adapters/agents/types.ts`
- Claude and Codex get the model as a CLI flag. OpenCode has no flag, so `prepare.sh` writes it to the OpenCode config file. `images/runner/agents/opencode/prepare.sh`
- An API address MUST be public `https` with no credentials, query or fragment. `packages/contracts/src/schemas/agents.ts`
- The API's outbound calls for model lists and connection checks MUST go through `guardedGetJson`: https only, no localhost or blocked IPs (checked again at connect time), no redirects, 5 s, 1 MB. `packages/core/src/net/guarded-http.ts`
- Upstream bodies and credentials MUST NOT reach errors or logs. `apps/api/src/agents/agents.service.ts`
- A credential is used only while the address stored with it in the Secret equals the agent's address. Changing the address clears the credential first, and the same save carries the new one. `packages/core/src/secrets/credential-secret.ts`, `apps/api/src/agents/agents.service.ts`
- A live model list is cached for 60 s in the api process, keyed by org, agent, credential version (`credential_updated_at`) and API address, at most 500 entries; fallback answers are never cached. A cache miss still reads the stored credential and needs `agent:read`. `apps/api/src/agents/models-cache.ts`, `apps/api/src/agents/agents.service.ts`
- `AGENT_MODELS_SOURCE` is `live` (default) or `builtin`. `packages/core/src/config.ts`

### Configs

- A project holds several named agent configurations. Names are unique per project (case-insensitive) and the kind cannot change after create. `apps/api/src/agents/agents.service.ts`
- Exactly one is the default: a partial unique index allows at most one, the service keeps at least one. Writers lock the project row first. `packages/db/migrations/0047_agent_configs.sql`
- A rule may name an agent; otherwise the project default applies. Intake freezes agent id, agent name, model (rule model, else agent model) and effort on the run. `packages/core/src/intake/process-ticket-event.ts`
- The agent's address, credential and max turns are read when the pod starts or resumes, not frozen. `apps/worker/src/activities/run.activities.impl.ts`
- Run time limit, paused keep, finished keep, idle end and automatic resumes are project-wide columns on `projects`. Max turns is per agent. The old limit columns on `agents` are unread. `apps/api/src/agents/agents.service.ts`
- Delete is refused (409) for the only agent, the default, an agent a rule names, or one used by a run that is not final or has a kept session. Old runs keep the frozen name. `apps/api/src/agents/blocking-runs.ts`
- Other providers are listed as "coming soon" and are not agent kinds. `packages/contracts/src/agent-kinds.ts`

### Prompts

- A rule binds exactly one of a skill or a custom prompt (at most 4000 characters). `reply` is a reserved command. `packages/contracts/src/schemas/rules.ts`, `packages/db/migrations/0012_rule_custom_prompt.sql`
- The prompt is one first line (the skill line, or the custom text) followed by the ticket template. Custom text replaces only that first line; the system lines come last. `packages/core/src/router/prompt.ts`
- Template placeholders are filled in one pass with one-line values, so ticket text cannot add lines or placeholders. The prompt MUST reach the runner as data (env), never through a shell string. `packages/core/src/router/prompt.ts`
- Duplicate active runs on a ticket are detected by rule id for custom prompts and by skill name for skill rules. `packages/core/src/router/route-event.ts`
- The built prompt is stored once per run as `final_prompt`, redacted. `apps/worker/src/activities/run.activities.impl.ts`
- A platform admin may replace the ticket template. It lives in `platform_prompt_templates` (no `org_id`, no RLS), one row per purpose, and MUST keep all three placeholders (at most 8000 characters). It MUST NOT hold secrets or tenant data. `packages/contracts/src/schemas/prompt-templates.ts`, `packages/core/src/prompt-template-store.ts`
- Intake snapshots the template on the run (null means the built-in default), so a later save changes only later runs. `packages/core/src/intake/process-ticket-event.ts`
- Audit entries for template changes hold the action and length, not the text. `apps/api/src/prompt-templates/prompt-templates.service.ts`
- Effort is a closed list per kind (Claude `low` to `max`, Codex `low` to `xhigh`, OpenCode none). The rule save checks it, intake freezes it, the worker checks it again and fails the run if the kind no longer accepts it. It is passed as `AGENT_EFFORT`. `apps/api/src/rules/rules.service.ts`, `packages/contracts/src/agent-kinds.ts`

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

Adapters keep provider detail out of the rest of the code. The guarded fetch and the address binding stop the API sending a saved credential to a private or unintended host. Snapshots keep a finished run reproducible: its prompt and cost do not change when a template or a price does.

## Consequences and known gaps

- Cost is an estimate. Tiered and batch rates are ignored, and the worker reuses a price version for up to 5 minutes.
- Only the Claude adapter declares a price provider, so Codex and OpenCode usage is never priced. The Codex runner prints no usage lines at all.
- A rule's model is not checked against the kind of the agent the rule runs with.
- A new agent kind needs an adapter, a capability row, a runner folder and a pinned CLI in the runner image.

## Related

[0102](0102-tenancy-and-data-access.md), [0104](0104-access-control-rbac.md), [0106](0106-ticket-intake-and-triggers.md), [0107](0107-run-sandbox-and-secrets.md), [0108](0108-run-lifecycle.md), [0110](0110-live-view-terminal-sse-transcript.md), [0112](0112-skills-store-and-writes.md). Issues #122, #248, #277, #406.
