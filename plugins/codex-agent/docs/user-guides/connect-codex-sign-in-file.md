## Before you start

This connects a project to OpenAI Codex with a ChatGPT sign-in, saved as the file `auth.json`. Runs use your ChatGPT plan and its usage limits, so they are billed to that plan and not per token. To pay per use instead, choose the **API key** choice.

The model GPT-5.5 (`gpt-5.5`) works only with an API key. Do not pick it for this choice.

The agent credential does not change whose name appears on comments and pull requests. That comes from the project's code and board connections.

## Who can do it

- In Agent Desk: a project Owner or Admin.
- At OpenAI: a person with a ChatGPT account whose plan includes Codex. The sign-in belongs to that person, and every run of this agent uses it. In a managed workspace, an admin may have to allow Codex or device code sign-in.

## Install Codex and sign in

You make a separate sign-in, in its own folder, only for Agent Desk. Your everyday Codex sign-in is left as it is.

1. On your own machine, install Codex:

```bash
npm install -g @openai/codex
```

2. Sign in. On macOS or Linux:

```bash
mkdir -p ~/.codex-agentdesk && CODEX_HOME=~/.codex-agentdesk codex -c 'cli_auth_credentials_store="file"' login
```

In Windows PowerShell:

```powershell
$env:CODEX_HOME="$env:USERPROFILE\.codex-agentdesk"
New-Item -ItemType Directory -Force $env:CODEX_HOME
codex -c 'cli_auth_credentials_store="file"' login
```

3. Your browser opens. Sign in with your ChatGPT account and approve.

On a machine with no browser, first turn on device code login in your ChatGPT security settings (in a managed workspace, an admin does this in the workspace permissions). Then add `--device-auth` to the sign-in command, open the link it prints on any device and enter the one-time code:

```bash
CODEX_HOME=~/.codex-agentdesk codex -c 'cli_auth_credentials_store="file"' login --device-auth
```

## Enter it in Agent Desk

- **auth.json contents**: the file is `~/.codex-agentdesk/auth.json` (Windows: `%USERPROFILE%\.codex-agentdesk\auth.json`). Do not paste the one in `.codex`. Show it with the command below, then copy the whole text, from the first `{` to the last `}`. The file stays on your machine, so you can show it again until you delete it. If it is not there, see the next section.

On macOS or Linux:

```bash
cat ~/.codex-agentdesk/auth.json
```

In Windows PowerShell:

```powershell
Get-Content "$env:USERPROFILE\.codex-agentdesk\auth.json"
```

The file must be from a ChatGPT sign-in: it holds `tokens` with a `refresh_token`. A file without a `refresh_token` is saved, but its runs fail at start. A file from an API key sign-in does not work: use the **API key** choice.

Do not use or copy this same ChatGPT sign-in anywhere else. Its token changes when it is refreshed, and one of the copies stops working. After you save it in Agent Desk, delete the file from your machine or leave the folder unused.

| Agent Desk field   | Where to find it                                     | Required | Secret |
| ------------------ | ---------------------------------------------------- | -------- | ------ |
| Name               | You choose it                                        | Yes      | No     |
| Account label      | You choose it, for example Work                      | No       | No     |
| auth.json contents | `~/.codex-agentdesk/auth.json`                       | Yes      | Yes    |
| Default model      | Pick it on the form, or leave the first standard one | No       | No     |

The file is secret. After you save it, it is never shown again.

1. In the project, open **Connections**, add a connector and choose OpenAI Codex.
2. Enter a **Name**, and under **Authentication** choose **Sign-in file (auth.json)**.
3. Paste the file, pick a **Default model** and select **Save agent**.

During project setup the form is the **Add your agent** step: pick OpenAI Codex under **Agent**, choose **Sign-in file (auth.json)** under **Credential type**, paste the file, pick the **Default model** and select **Continue**. There is no **Name** or **Account label** field there.

## If the file is not there

Run the sign-in command again, then check that you are signed in. On macOS or Linux:

```bash
CODEX_HOME=~/.codex-agentdesk codex login status
```

In Windows PowerShell:

```powershell
$env:CODEX_HOME="$env:USERPROFILE\.codex-agentdesk"
codex login status
```

## Permissions

There are no scopes to choose. The sign-in lets runs use Codex on your ChatGPT plan.

## Triggers and people

The agent has no polling or webhook setting, and no provider users to map. Those belong to the project's code and board connections.

## Check that it works

A sign-in file cannot be tested on its own, so the agent shows **Not checkable**. Start a run with this agent and see that it begins to work.

## Expiry, replacing and removing

- Agent Desk refreshes the sign-in for you. If OpenAI ends the sign-in (for example after you sign out everywhere or change your password), runs ask for it to be set again. Sign in again with the commands above, edit the agent, select **Replace** and paste the new file.
- To stop using it, delete the agent on **Connections**. Deleting is refused for the default or only agent, while a spawner names the agent, or while a run still needs it.

## Common errors

| Problem                          | Fix                                                                          |
| -------------------------------- | ---------------------------------------------------------------------------- |
| `codex` is not found             | Run the install command again and open a new terminal                        |
| Device code sign-in is refused   | Turn on device code login in ChatGPT security settings, or ask your admin    |
| **The file is not valid JSON**   | Copy the whole file again, with nothing before or after it                   |
| Runs fail at start               | The file has no `refresh_token` or is from an API key sign-in. Sign in again |
| Runs say the sign-in must be set | Sign in again and replace the file. Do not use the same sign-in elsewhere    |
| Runs stop at a usage limit       | Wait for your plan's limit to reset, or use the **API key** choice           |

## Official docs

- [Codex authentication](https://learn.chatgpt.com/docs/auth), checked 2026-12-29
- [Maintain Codex account auth in CI/CD](https://learn.chatgpt.com/docs/auth/ci-cd-auth), checked 2026-12-29
- [Using Codex with your ChatGPT plan](https://help.openai.com/en/articles/11369540-using-codex-with-your-chatgpt-plan), checked 2026-12-29
