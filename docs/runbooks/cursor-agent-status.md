# Cursor agent status

Agent Desk has no Cursor agent. This note records what is known about the Cursor CLI, what is not, and how to finish the check.

**Applies to:** ticket #752, criterion "Cursor is supported through a stable headless CLI/agent interface, or its blocker and a viable alternative are documented with evidence".

## Result

- Cursor is not supported.
- **The criterion is not met.** No blocker is established: no official Cursor document could be opened, so there is no evidence either way. The unconfirmed search results below suggest that a headless mode exists.

## What could not be read

On 2026-12-30, from a runner pod, every attempt to open an official page failed with HTTP 403:

| URL                                                       | Error                                               |
| --------------------------------------------------------- | --------------------------------------------------- |
| `https://cursor.com/docs/cli/headless`                    | HTTP 403 Forbidden                                  |
| `https://cursor.com/docs/cli/headless.md`                 | HTTP 403, `Network access blocked: cursor.com`      |
| `https://cursor.com/docs/cli/reference/authentication.md` | HTTP 403 Forbidden                                  |
| `https://docs.cursor.com/en/cli/headless`                 | HTTP 403, `Network access blocked: docs.cursor.com` |
| `https://prod.cursor.com/docs/cli/reference/parameters`   | HTTP 403 Forbidden                                  |

## What a web search reported

A web search tool returned machine-written summaries of search results on 2026-12-30. **No page behind them was opened**, so every line is `not tested`: treat it as a lead to check, not as a fact. No Cursor CLI was installed or run, and no account was used.

| Topic               | Lead                                                                                                                                                                                 | Status       | Where to check                                                                                                                                                                 |
| ------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Unattended runs     | A print mode, `-p` / `--print`, for scripts and CI. The binary is named `agent` on some pages and `cursor-agent` on others. `--trust` skips the workspace trust prompt in this mode. | `not tested` | <https://cursor.com/docs/cli/headless>, <https://cursor.com/docs/cli/reference/parameters>                                                                                     |
| Authentication      | An API key from the Cursor dashboard, passed as `CURSOR_API_KEY` or `--api-key`.                                                                                                     | `not tested` | <https://cursor.com/docs/cli/reference/authentication>                                                                                                                         |
| Availability limits | Team admins can block print mode. A forum post (not the vendor) says service accounts are Enterprise only.                                                                           | `not tested` | <https://cursor.com/docs/cli/headless>, <https://forum.cursor.com/t/technical-support-secure-cursor-agent-cli-integration-api-limits-authentication/177579>                    |
| Billing             | With your own model key, Teams and Enterprise plans still pay a Cursor per-token rate. Licence terms for running it as a service were not found.                                     | `not tested` | <https://cursor.com/help/models-and-usage/api-keys>, <https://cursor.com/docs/account/pricing>                                                                                 |
| Resume              | `--resume [chatId]`, and `agent resume` for the latest chat. How a script gets the chat id was not found in vendor pages.                                                            | `not tested` | <https://cursor.com/docs/cli/reference/parameters>                                                                                                                             |
| Hooks and events    | `hooks.json` hooks, and `--output-format stream-json` in print mode. Forum posts disagree on which hooks the CLI fires.                                                              | `not tested` | <https://cursor.com/docs/hooks>, <https://cursor.com/docs/cli/reference/output-format>, <https://forum.cursor.com/t/cursor-cli-doesnt-send-all-events-defined-in-hooks/148316> |
| Session logs        | Hooks receive a `transcript_path` to a `.jsonl` file, or null.                                                                                                                       | `not tested` | <https://cursor.com/docs/hooks>                                                                                                                                                |
| Credential broker   | Forum posts say requests go through Cursor's own backend whatever base URL is set. No official page on a custom endpoint or proxy was found.                                         | `not tested` | <https://forum.cursor.com/t/subagents-ignore-users-own-api-key-always-bill-against-cursor-plan/152971>                                                                         |

## Credential broker

It is **not shown** that Cursor cannot be used with the [credential broker](../adr/0107-run-sandbox-and-secrets.md). Under the broker the pod holds a placeholder, and the broker adds the real key to requests to the listed hosts. Whether the Cursor CLI works that way (which hosts it calls, whether it honours a proxy and the run's CA, whether it accepts a placeholder key) is `not tested`.

## Alternative in this repo

Use the OpenCode agent, plugin id `opencode-agent` (agent provider `opencode`). It is built in (`packages/core/src/providers/builtin.ts`), and its manifest (`plugins/opencode-agent/src/manifest.ts`) declares:

- a credentials file, or an API key with an OpenAI-compatible endpoint; both reach the pod through the credential broker (`plugins/opencode-agent/src/adapter.ts`, `plugins/opencode-agent/src/pod-access.ts`);
- free models that need no credential.

It does not give you Cursor's own models or a Cursor subscription.

## Finish the check

1. From a machine that can reach `cursor.com`, open each URL in the table above. For each claim you confirm, change `not tested` to `documented`, with the URL and the date you read it.
2. Confirm the four open points: an unattended mode, a key that works through the broker, resume by id, and hooks or logs for activity and transcript.
3. If all four hold, plan a Cursor agent plugin with [build-an-agent-plugin.md](build-an-agent-plugin.md). If one fails, record it here as the blocker, with the vendor's words.

## Troubleshooting

| Symptom                          | Fix                                                                       |
| -------------------------------- | ------------------------------------------------------------------------- |
| `Network access blocked: <host>` | The pod's network policy refuses the host. Read the pages somewhere else. |
