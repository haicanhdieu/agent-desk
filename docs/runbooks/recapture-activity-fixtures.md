# Re-capture the activity fixtures

Replace the hand-written or fake-host activity fixtures with payloads captured from a real run of each agent CLI, and re-capture them whenever a CLI pin changes. Rules: [ADR-0108](../adr/0108-run-lifecycle.md) (activity line) and [ADR-0111](../adr/0111-agents-models-prompts-usage.md) (the runner folder owns the mapper).

**Applies to:** the Claude, Codex, OpenCode, Gemini CLI and GitHub Copilot CLI plugins.

## Status today

The Codex and OpenCode activity fixtures are **hand-written** to each CLI's documented hook shapes, and scrubbed. They are not captured from a live run, and were written for the versions in the last column, older than the current pins (Codex 0.179.0, OpenCode 2.6.7); this is an open item. The Claude ones are now captured from 2.1.357, except two events the run did not produce. The mappers are tested against them, so a real payload that differs from the docs is not yet caught.

| Plugin             | Where the activity payloads live                                                   | Pin (in `runner.json`) | Fixtures written for  |
| ------------------ | ---------------------------------------------------------------------------------- | ---------------------- | --------------------- |
| Claude             | `plugins/claude-agent/runner/test/fixtures/activity-*.json`                        | `2.1.357`              | `2.1.357`             |
| Codex              | `recordedEvents` in `plugins/codex-agent/runner/test/activity.test.ts`             | `0.179.0`              | `0.172.0`             |
| OpenCode           | `plugins/opencode-agent/runner/test/fixtures/activity-*.json`                      | `2.6.7`                | `2.4.4`               |
| Gemini CLI         | `plugins/gemini-cli-agent/runner/test/fixtures/gemini-hooks/events.jsonl`          | `0.74.1`               | `0.74.1`, fake hosts  |
| GitHub Copilot CLI | `plugins/github-copilot-cli-agent/runner/test/fixtures/copilot-hooks/events.jsonl` | `1.0.129`              | `1.0.129`, fake hosts |

## How the GitHub Copilot CLI fixtures were recorded

The pinned `@github/copilot` 1.0.129 ran in a `node:22` slim container (linux-arm64) under tmux, on a Docker network with no route out, against fake GitHub, Copilot and provider hosts with placeholder credentials. The hook payloads and the session log were saved and scrubbed; no file is hand-written, and nothing is checked with a real account. What was recorded and what was cut is in `plugins/github-copilot-cli-agent/runner/test/fixtures/README.md`; the CLI facts found on the way are in `plugins/github-copilot-cli-agent/test/fixtures/spike.json`. The repository has no script that replays this capture.

## How the Gemini CLI fixtures were recorded

The pinned `@google/gemini-cli` 0.74.1 ran in a `node:22` slim container (linux-arm64) under tmux, on a Docker network with no route out, against fake Google hosts with placeholder credentials. The hook payloads and the session log were saved and scrubbed; no file is hand-written, and nothing is checked with a real account. What was recorded and what was cut is in `plugins/gemini-cli-agent/runner/test/fixtures/README.md`; the CLI facts found on the way, each marked documented or observed, are in `plugins/gemini-cli-agent/test/fixtures/spike.json`. The repository has no script that replays this capture.

## Steps

1. Start a run of the agent on the pinned CLI version, from a pod (devbox or the cluster you use; see [local-dev.md](local-dev.md)). Give it a task that makes the agent plan (a todo list), start a helper (a subagent) and run a long shell command in the background.
2. Capture the raw hook input of each event the mapper handles, one file per event: Claude, Codex, Gemini CLI and GitHub Copilot CLI pass it to the hook command on stdin as JSON, OpenCode hands its plugin the event objects. Log it from a throwaway copy of the hook in the pod; never commit the raw capture.
3. Scrub each file: replace the session id, paths, ticket text and any token with placeholders. Keep a fake secret in `command` fields on purpose where a test asserts the mapper never puts it on the wire (`activity-stop-shell.json`).
4. Replace the matching fixture, keep the file names, and update the date and the note in `fixtures/README.md` (Claude, Gemini CLI, GitHub Copilot CLI) or in the test header (Codex, OpenCode) to say it is now captured, with the CLI version.
5. Run the activity cases only:

```sh
pnpm --filter @agentdesk/plugin-claude-agent exec vitest run runner/test/activity.test.ts -t "<case>"
pnpm --filter @agentdesk/plugin-codex-agent exec vitest run runner/test/activity.test.ts -t "<case>"
pnpm --filter @agentdesk/plugin-opencode-agent exec vitest run runner/test/activity.test.ts -t "<case>"
pnpm --filter @agentdesk/plugin-gemini-cli-agent exec vitest run runner/test/activity.test.ts -t "<case>"
pnpm --filter @agentdesk/plugin-github-copilot-cli-agent exec vitest run runner/test/activity.test.ts -t "<case>"
```

6. Diff the result against the old fixtures. A changed field name or event order is a mapper bug or a changed CLI: fix `activity.mjs`, not the fixture, unless the fixture was wrong. Do not weaken an assertion to get green.

## When the CLI pin changes

Bump `install.version` in `runner.json`, re-capture the fixtures above on that version, and diff them against the previous ones before merging. A pin change without new fixtures leaves the mapper tested against the old shapes.

## Troubleshooting

| Symptom                                 | Fix                                                                                                            |
| --------------------------------------- | -------------------------------------------------------------------------------------------------------------- |
| The mapper test fails on a real payload | The CLI's shape differs from the docs: update `activity.mjs` and its test together                             |
| A secret shows in a fixture             | Scrub it before committing; a real secret in git is an incident ([incident-response.md](incident-response.md)) |
