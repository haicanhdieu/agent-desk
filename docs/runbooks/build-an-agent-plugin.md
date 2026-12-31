# Build an agent plugin

Add a new agent CLI (like Claude Code, Codex, OpenCode, Gemini CLI or GitHub Copilot CLI) as a plugin: its package, its runner folder and its tests. The rules are in [ADR-0105](../adr/0105-provider-plugins-and-connections.md) (plugin contract and runner layout), [ADR-0107](../adr/0107-run-sandbox-and-secrets.md) (the pod and the image), [ADR-0108](../adr/0108-run-lifecycle.md) (the line protocol, including the activity line) and [ADR-0111](../adr/0111-agents-models-prompts-usage.md) (agent behaviour).

**Applies to:** a new `plugins/<id>-agent` package. Adding a dependency (a new package, a CLI, a CI action) needs human approval first ([AGENTS.md](../../AGENTS.md)).

## 1. The package

1. Create `plugins/<id>-agent` with the same files as `plugins/codex-agent`: `package.json` (`@agentdesk/plugin-<id>-agent`), `src/` (manifest and runtime), `test/contract.test.ts`, `tsconfig.json` and `vitest.config.ts`. The vitest `include` MUST list both `test/**/*.test.ts` and `runner/test/**/*.test.ts`.
2. Import only `@agentdesk/plugin-sdk`, `zod` and Node built-ins (the plugin boundary check and lint enforce it).
3. Add the package to `packages/core/package.json` and to `BUILTIN_AGENT_PACKAGES` in `packages/core/src/providers/builtin.ts` (the `PROVIDER_PLUGINS` default follows it). Name the plugin in `PROVIDER_PLUGINS` in `.env.example`, and in any `.env` or deployment that sets its own list.
4. Add the lists a new package is not picked up by:
   - a `COPY plugins/<id>-agent/package.json` line in `apps/api/Dockerfile`, `apps/worker/Dockerfile` and `apps/web/Dockerfile`;
   - a row in the coverage matrix of `.github/workflows/ci.yml`, a floor in `coverage-thresholds.json` and the name in `PLUGIN_PACKAGES` of `scripts/coverage-check.ts` (with the copies of that list in `scripts/coverage-check.test.ts` and `scripts/coverage-ratchet.test.ts`);
   - an entry in `ENDPOINT_OF` of `packages/core/src/kube/fake-pod.mjs`, keyed by the agent id (the fake pod refuses an id that is not in it).
5. Ship `gate/spec.ts`, the broker gate spec: a case for every credential type, with fake hosts ([ADR-0105](../adr/0105-provider-plugins-and-connections.md)).
6. Write one setup guide per credential type in `plugins/<id>-agent/docs/user-guides/`, set it as that type's `guide` in the manifest (the manifest reads the file when it is imported, so write the guide first) and link it from [`docs/user-guides/README.md`](../user-guides/README.md).
7. If the CLI installs plugins listed in the repository, name those files in the manifest's `pluginConfigPaths` and give the package a `previewPlugins` that parses them as the runner's `select-plugins.mjs` does, with one fixture both read ([ADR-0105](../adr/0105-provider-plugins-and-connections.md)). Without it the app shows that agent's plugins only from a setup test.
8. In `test/contract.test.ts` call `runAgentContractSuite` and `runAgentRunnerContractSuite({ runnerDir })` from `@agentdesk/plugin-sdk/testkit`, as the other agent plugins do. The runner suite checks that `runner.json` parses, every file it names exists, the hook exits 0 on a malformed payload, activity lines parse, `seq` never goes backwards, a replay adds no new item, and nothing is written outside the state dir.

## 2. The runner folder

`plugins/<id>-agent/runner/` holds everything CLI-specific. The image knows no agent by name: `scripts/runner-context.mjs` copies each `plugins/<id>-agent/runner` into the build context and the Dockerfile lays it out as `agents/<id>/`.

| File                      | Does                                                                                                               |
| ------------------------- | ------------------------------------------------------------------------------------------------------------------ |
| `runner.json`             | The manifest the image reads (below)                                                                               |
| `commands.sh`             | Sourced by the entrypoint: how to launch and resume the CLI (must exist, it is the allowlist)                      |
| `prepare.sh`              | Runs before the agent starts (config the CLI needs, such as the model)                                             |
| `hook.mjs`                | Turns the CLI's hook or plugin events into `agentdesk: state ...` lines                                            |
| `transcript.mjs`          | Reads the CLI's own session log into `agentdesk: transcript ...` lines                                             |
| `activity.mjs` (optional) | Maps hook input to activity ops; the neutral `agents/activity-line.mjs` builds the `agentdesk: activity ...` lines |
| a managed config          | The CLI's managed settings, so a repo cannot turn the hooks off; named in `managedConfigs`                         |

### runner.json

```json
{
  "install": { "package": "<npm package>", "version": "<exact version>", "bin": "<binary>" },
  "managedConfigs": [{ "file": "<file in this folder>", "target": "/etc/<dir>/<file>" }],
  "scripts": {
    "hook": "hook.mjs",
    "transcript": "transcript.mjs",
    "activity": "activity.mjs",
    "commands": "commands.sh",
    "prepare": "prepare.sh",
    "pluginsInstall": "<optional script that installs the repository's CLI plugins>"
  },
  "skillFolder": ".<dir>/skills"
}
```

- `install.version` MUST be an exact version. `install.sha256` is the digest of the package tarball; `install-agents.mjs` refuses a mismatch. The field is optional in the schema, but every built-in plugin sets it, and so MUST a new one.
- `install.verify` is an optional list of `{ "path", "sha256" }`, the path relative to the install dir; the build refuses a mismatch. Use it for a platform binary that the CLI's package pulls in (GitHub Copilot CLI pins its linux arm64 binary, so an amd64 build fails).
- An address the CLI is given (an own provider) is passed on by `commands.sh` as `AGENT_ENDPOINT_URL`, so the runner checks it as public and shows its origin on the launch line. It runs before `prepare.sh`.
- `managedConfigs[].target` MUST be an absolute path under `/etc`; the Dockerfile refuses anything else. Each file is copied there root-owned with mode 0644, so the run user cannot edit it. A plugin may list several (Gemini CLI has one per sign-in choice).
- Every `plugins/<id>-agent` with a `runner/` folder MUST have `runner/runner.json`: the image build reads it for each such folder.
- `pluginsInstall` is left out when the agent installs no repository plugins.
- Declare in `activity.mjs` which kinds the CLI can report (`tasks`, `subagents`, `background`: `reported` or `unsupported`). An agent that cannot report a kind says `unsupported`, which the worker stores and the API returns as such, so the page can tell it from an empty list.
- `transcript.mjs` sends what the CLI's full transcript view shows, tool results and subagent threads included, within the limits in [ADR 0110](../adr/0110-live-view-terminal-sse-transcript.md). Say how the CLI draws it in the manifest's `transcript` (`src/manifest.ts`); without it the page uses a neutral look.
- The activity mapper MUST NOT put a shell command, tool output or file content on the wire; send ids, a short title and a status.

## 3. Tests

Test cases only, never a whole suite ([tests-and-e2e.md](tests-and-e2e.md)):

```sh
pnpm --filter @agentdesk/plugin-<id>-agent exec vitest run runner/test/<id>-hook.test.ts -t "<case>"
pnpm --filter @agentdesk/plugin-<id>-agent exec vitest run test/contract.test.ts -t "<case>"
```

Write one test file per script (hook, transcript, usage if the CLI reports it, entrypoint, activity) under `runner/test/`, with recorded payloads under `runner/test/fixtures/`. Fixtures MUST be scrubbed (placeholders for ids, paths and text, no secrets). If a fixture is not captured from a live run, say so in a `README.md` beside it ([recapture-activity-fixtures.md](recapture-activity-fixtures.md)).

## 4. Check the image context

```sh
node scripts/runner-context.mjs "$(mktemp -d)"
```

It prints a hash. The folder `plugins/<id>-agent` then appears in the context under `plugins/`.

## Troubleshooting

| Symptom                                       | Fix                                                                                            |
| --------------------------------------------- | ---------------------------------------------------------------------------------------------- |
| `agentdesk: unsupported agent` in the pod log | `agents/<id>/commands.sh` is missing from the image: check `commands.sh` and rebuild the image |
| Build fails with `bad managedConfigs entry`   | `target` is not an absolute `/etc/...` path, or `file` has a character outside `A-Za-z0-9._-`  |
| Build fails with `sha256 mismatch`            | The pinned version's tarball changed or the digest is wrong; re-compute it from `npm pack`     |
| Agent never shows in the app                  | The plugin id (`<id>-agent`) is not in `PROVIDER_PLUGINS`, or its manifest major differs       |
