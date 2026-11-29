# Rule effort: mechanisms and level names per agent kind

Verified on 2026-11-29 against the CLI versions pinned in `images/runner/Dockerfile` (Claude Code 2.1.323, Codex 0.172.0, OpenCode 2.4.1), by running the installed binaries.

| Kind     | Mechanism                                                                                                         | Levels                                | Source                                                                                                                                                    |
| -------- | ----------------------------------------------------------------------------------------------------------------- | ------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------- |
| claude   | CLI flag `--effort <level>`                                                                                       | `low`, `medium`, `high`, `xhigh`, `max` | `claude --help` (2.1.323). An unknown value is ignored with a warning and the default is used, so the contract must reject it.                          |
| codex    | Config override `-c model_reasoning_effort="<level>"` (same key as `~/.codex/config.toml`)                        | `low`, `medium`, `high`, `xhigh`        | `codex debug models` (0.172.0): `low`, `medium`, `high`, `xhigh` are supported by every model; `max` and `ultra` only by some. The CLI accepts any string (`-c model_reasoning_effort="bogus"` starts) and the API then rejects it, so the contract must reject it. |
| opencode | none: the TUI has no effort flag (`opencode --help`), and `#variant` is part of the model id on `opencode run` only | unsupported (empty)                   | `opencode --help` (2.4.1), `packages/core/test/fixtures/agents/opencode/spike.json` (`modelFlag`)                                                         |

## Notes for later tasks

- Both mechanisms exist, so no kind with an expected effort setting is unsupported. OpenCode stays empty as the spec says.
- Levels are per model in the CLIs. The plan keeps them per kind. Codex's `max` and `ultra` are not on every model (`gpt-5.5` lacks them; `gpt-6-luna` lacks `ultra`), so the Codex list is the common set. Claude's list is the CLI's own list.
- Agent call: `effortLevels` is `['low','medium','high','xhigh','max']` for claude and `['low','medium','high','xhigh']` for codex, because those are the documented values and the common Codex set. Task 2 should use them as written.
- Codex: apply the setting in `commands.sh` as a quoted `-c` element built from `AGENT_EFFORT` (a closed list, never free text), next to the existing `-c` options. Claude: `${AGENT_EFFORT:+--effort "$AGENT_EFFORT"}` next to `--model`.
