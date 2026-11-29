# Rule effort selector (issue #336)

## Intent

Rules choose an agent and model. They should also choose an effort level, to trade cost against reasoning depth per rule. A saved effort must reach the agent process; saving it in the form alone is not enough.

## Goals

- An **Effort** dropdown next to Model on the create and edit Rule forms, built like the agent and model fields.
- Options are the levels the chosen agent kind supports, plus "Default" (null, the agent's own default).
- Effort is saved on the rule, frozen on the run at intake, passed to the runner, and shown in run details and the launch log line.
- Existing rules (null effort) behave exactly as today.
- An unsupported effort for the agent kind is rejected with a clear error, never silently dropped.

## Non-goals

- Per-model effort catalogs. Levels are per agent kind.
- An effort default on the Agent itself.
- A slider. A dropdown matches the Agent and Model fields.

## Approaches

1. **Per agent kind (chosen).** `effortLevels` added to `AGENT_KIND_CAPABILITIES`. Simple and static. It cannot express a model within a kind that lacks effort; the CLI's rejection then shows up as a run error.
2. Per model for everything. Accurate, but live model lists do not report effort, so the catalog needs constant upkeep.
3. Per kind with per-model exceptions for built-ins. More accurate than 1, more upkeep. Can be added later.

Agent call: option 1, because the request is a plain dropdown like Agent and Model.

## Design

- **contracts:** `effortLevels: readonly string[]` per kind in `agent-kinds.ts` (empty means unsupported). `effort: string | null` on `RuleDto`, the create and update requests, and `RunDto`. A schema check rejects levels the agent kind does not support.
- **db:** migration 0051 adds nullable `effort` to `rules` and `runs`, with a length check. No applied migration is edited.
- **api:** `rules.service` validates effort against the resolved agent's kind (422 on `/effort`). If a rule has no agent, the project default agent's kind is used. When a rule's agent changes, an effort the new kind does not support is rejected.
- **core:** intake copies `rule.effort` to the run insert next to `model`. `AgentAdapter.launchEnv` takes `effort` and emits `AGENT_EFFORT`.
- **worker:** loads the run's effort and re-validates it at Job creation (non-retryable error with an actionable message).
- **runner:** each agent's `commands.sh` or `prepare.sh` applies `AGENT_EFFORT` with that agent's own mechanism. The launch line gains `effort <e>`.
  - Claude and Codex are expected to have a CLI or config setting for effort; the exact flag, key and level names must be verified against the CLI versions in the runner image.
  - OpenCode: `effortLevels` is empty at first, so the field is shown disabled with a note and "Default" applies.
- **web:**
  - `RuleForm` gets an `EffortPicker` (Select with "Default" plus levels), always shown; disabled with a note when the chosen agent has no effort setting, and still editable while a saved effort is not in its levels.
  - Changing the agent clears an effort the new agent does not support.
  - The edit form shows the saved value.
  - `rules.form.ts` carries `effort` through create and PATCH, and maps the `/effort` problem pointer to the field.
  - The run side panel shows effort next to the model.
  - Design tokens only. A story is added. Loading, empty and error states follow the Model field.

## Access and tenant scope

No new routes or permissions. Existing rule create and update routes keep their `routeAccess` entries and permissions. Effort is a column on org-scoped, project-scoped rows reached only through `withOrg` and the project filters already in place. The tenant comes from the session.

## Tests

- **contracts:** schema accepts and rejects effort.
- **api:** rule create and update: valid effort, unsupported effort (422), agent change, and the existing allowed, 403, 404, cross-tenant and project-scope cases extended with effort.
- **core:** intake freezes effort on the run; `launchEnv` per adapter.
- **worker:** Job creation passes `AGENT_EFFORT` and rejects unsupported effort.
- **runner:** entrypoint tests per agent that effort is applied, and that the launch line shows it.
- **web:** form, picker and `rules.form` unit tests.
- **e2e:** mock Playwright rule-effort spec; local spec that a run starts with the configured effort; a role-based case.

## Needs approval

None. No new dependencies.

## Left to the builder

- Exact level names and CLI mechanism per agent, verified in the runner image.
- Migration and test details.
