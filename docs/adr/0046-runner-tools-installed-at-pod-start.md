# 0046. Runner tools installed at pod start

- Status: Accepted
- Date: 2026-12-04
- Source: [Multi-provider projects design](../superpowers/specs/2026-12-04-multi-provider-projects-design.md); [plan](../superpowers/plans/2026-12-04-multi-provider-projects.md) Task 13; issue #399
- Amends: [0010](0010-one-kubernetes-job-per-run.md) (the runner image content), [0019](0019-repo-setup-and-approved-store-plugins.md) (the fresh-start phases)

## Context

The runner image bakes the `gh` CLI. A provider plugin (for example GitLab) can need its own CLI (`glab`) in the run pod. Baking every provider CLI into the image would grow it and tie its release to every plugin. Plugins already declare runner tools in their package ([0045](0045-provider-plugin-sdk-and-independent-plugin-packages.md)).

## Decision

- **Declaration to pod.** `buildRunJob` takes `runnerTools?: readonly RunnerTool[]` (default none). It re-validates the list with strict rules (name `^[a-z][a-z0-9-]{0,31}$`, version `^[0-9A-Za-z.+-]{1,32}$`, https URLs only, 64-hex sha256, `tokenEnv` `^[A-Z][A-Z0-9_]{0,63}$`) and throws before any spec is built. The list reaches the run container as one JSON env value, `AGENTDESK_RUNNER_TOOLS`, on a fresh start. It holds declarations only: no ticket or comment text and no credential.
- **Install.** On a fresh start, in the same phase as the Claude Code plugins and before the agent, `install-tools.mjs` picks the artifact for `uname -m`, downloads it to a temp file, checks the sha256, extracts the binary named `<name>` into `$HOME/.agentdesk/tools/<name>/` and links `bin/agentdesk-tool` as `<name>` in `$HOME/.agentdesk/bin`, which the entrypoint puts first on `PATH` (also on resume, since the volume keeps the tools).
- **Token.** The wrapper `agentdesk-tool` generalises `bin/gh`: it exports the tool's `tokenEnv` from `$AGENTDESK_TOKEN_FILE` on every call, so a rotated token is used at once. The variable name is recorded at install time and checked again by the wrapper. Board and provider credentials never enter the pod Secret.
- **Failure.** Any install failure prints only `agentdesk: tool <name> failed` and the pod exits with code 86, so the run fails at the setup stage like any setup failure. No URL and no tool output are printed. Agent call: this fixed code and line are not a new `FailureCode` value, because a new value would need a contracts and `runs` check-constraint change that the spec does not list.
- **`gh` stays baked in** to the image as before.

## Consequences

- A new provider CLI needs no image rebuild: the plugin declares it with a pinned sha256 per architecture.
- A pod start needs network access to the artifact host for each declared tool; a blocked host fails the run at setup with the fixed line.
