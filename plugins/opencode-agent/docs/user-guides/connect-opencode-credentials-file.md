## Before you start

This connects a project to OpenCode with a credentials file: a ChatGPT sign-in, API keys for OpenAI, Anthropic and OpenRouter, or several of them. Each provider in the file bills you: a ChatGPT sign-in uses your plan and its usage limits, and API keys are billed per use to the account that owns the key. To use your own model server instead, choose **API endpoint and key**.

You sign in into a separate folder, made only for Agent Desk, and then **export** the file from it. Your everyday OpenCode setup is left as it is. There is no `auth.json` to copy.

The agent credential does not change whose name appears on comments and pull requests. That comes from the project's code and board connections.

## Who can do it

- In Agent Desk: a project Owner or Admin.
- At the provider: for ChatGPT, a person with a ChatGPT plan that includes Codex. For an API key, a person who is allowed to create keys in an OpenAI, Anthropic or OpenRouter account with billing set up.

## 1. Install OpenCode v2

On macOS or Linux:

```bash
curl -fsSL https://opencode.ai/v2/install | bash
```

Or with npm, on any system:

```bash
npm install -g @opencode/cli
```

On Windows you can instead download the zip file named in the [OpenCode v2 documentation](https://opencode.ai/v2/docs/). The old `opencode-ai` package cannot export: do not use it.

## 2. Sign in

Every command below uses the Agent Desk folder and `--standalone`. Run one sign-in for each provider you want in the file. The file may hold only one active login per provider.

**ChatGPT sign-in.** When asked how to sign in, choose **Codex browser (legacy)**, or **Codex device code (legacy)** on a machine with no browser. Do not choose **Sign in with ChatGPT**.

```bash
XDG_DATA_HOME=~/.opencode-agentdesk opencode auth login --standalone openai
```

**API keys.** Run the line for the provider and paste the key when asked:

```bash
XDG_DATA_HOME=~/.opencode-agentdesk opencode auth login --standalone openai --method key
XDG_DATA_HOME=~/.opencode-agentdesk opencode auth login --standalone anthropic --method key
XDG_DATA_HOME=~/.opencode-agentdesk opencode auth login --standalone openrouter --method key
```

Create the key first. Each is shown only once, so copy it at once:

- OpenAI: [platform.openai.com/api-keys](https://platform.openai.com/api-keys), **Create new secret key**.
- Anthropic: [API keys in the Anthropic Console](https://platform.claude.com/settings/keys), **Create key**.
- OpenRouter: [API keys](https://openrouter.ai/settings/keys), create a key and set a credit limit if you want one.

In Windows PowerShell, set the folder once, then run the same commands in that window without the `XDG_DATA_HOME=...` part:

```powershell
$env:XDG_DATA_HOME="$env:USERPROFILE\.opencode-agentdesk"
opencode auth login --standalone openai
```

## 3. Export the file and enter it in Agent Desk

- **Credentials file**: run the export command below that matches your sign-in. It writes `credentials.json` in the current folder. Copy the **whole** text, from the first `[` to the last `]`. You can export it again as often as you like from the same folder. If it is missing or empty, see **If the export fails**.

For one provider, name it (`openai`, `anthropic` or `openrouter`):

```bash
XDG_DATA_HOME=~/.opencode-agentdesk opencode auth export --standalone openai > credentials.json
```

```bash
XDG_DATA_HOME=~/.opencode-agentdesk opencode auth export --standalone anthropic > credentials.json
```

```bash
XDG_DATA_HOME=~/.opencode-agentdesk opencode auth export --standalone openrouter > credentials.json
```

For several providers, leave out the name. The folder holds only the logins you made for Agent Desk:

```bash
XDG_DATA_HOME=~/.opencode-agentdesk opencode auth export --standalone > credentials.json
```

Show the file with `cat credentials.json` (PowerShell: `Get-Content credentials.json`).

| Agent Desk field | Where to find it                                          | Required | Secret |
| ---------------- | --------------------------------------------------------- | -------- | ------ |
| Name             | You choose it                                             | Yes      | No     |
| Account label    | You choose it, for example Work                           | No       | No     |
| Credentials file | The exported `credentials.json`                           | Yes      | Yes    |
| Default model    | Pick or type it as provider/model, or keep OpenCode's own | No       | No     |

The file is secret. After you save it, it is never shown again.

1. In the project, open **Connections**, add a connector and choose OpenCode.
2. Enter a **Name**, and under **Authentication** choose **Credentials file**.
3. Paste the file, set a **Default model** if you want one, for example `anthropic/claude-sonnet-4-5`, and select **Save agent**.
4. Delete the file from your machine, after either this form or project setup (below): `rm credentials.json` (PowerShell: `Remove-Item credentials.json`).

During project setup the form is the **Add your agent** step: pick OpenCode under **Agent**, choose **Credentials file** under **Credential type**, paste the file, pick the **Default model** and select **Continue**. There is no **Name** or **Account label** field there.

Do not use or copy this same ChatGPT sign-in anywhere else. Its token changes when it is refreshed, and one of the copies stops working. Leave the Agent Desk folder unused.

## If the export fails

- **Unknown command:** your OpenCode is an old version. Install v2 as above.
- **The file is `[]`:** you are not signed in in that folder. Check what the folder holds, and that every command had the folder:

```bash
XDG_DATA_HOME=~/.opencode-agentdesk opencode auth list --standalone
```

## Permissions

There are no scopes to choose for a ChatGPT sign-in. An API key needs to be allowed to call models.

## Triggers and people

The agent has no polling or webhook setting, and no provider users to map. Those belong to the project's code and board connections.

## Check that it works

A credentials file cannot be tested on its own, so the agent shows **Not checkable**. Start a run with this agent and see that it begins to work.

## Expiry, replacing and removing

- Agent Desk refreshes a ChatGPT sign-in for you. If the provider ends it, or a key expires or is revoked, sign in again, export again, edit the agent, select **Replace** and paste the new file.
- To stop using it, delete the agent on **Connections**. Deleting is refused for the default or only agent, while a spawner names the agent, or while a run still needs it. Then revoke the keys at the providers.

## Common errors

| Problem                                | Fix                                                                                        |
| -------------------------------------- | ------------------------------------------------------------------------------------------ |
| `opencode` is not found                | Install it again and open a new terminal                                                   |
| **The file is not valid JSON**         | Copy the whole file again, with nothing before or after it                                 |
| **A run cannot use this file**         | Keep one active login per provider, only ChatGPT, OpenAI, Anthropic or OpenRouter logins   |
| The logins are larger than 16 KiB      | Export only the providers you need                                                         |
| Runs say the sign-in must be set again | Sign in and export again, then replace the file. Do not use the same sign-in anywhere else |
| Runs fail on billing or limits         | Add credits or raise the limit at the provider, or wait for your plan's limit to reset     |

## Official docs

- [OpenCode v2 documentation](https://opencode.ai/v2/docs/), checked 2026-12-29
- [OpenCode v2 commands](https://opencode.ai/v2/docs/cli/commands), checked 2026-12-29
- [OpenAI API keys and service accounts](https://developers.openai.com/api/docs/guides/api-keys), checked 2026-12-29
- [Anthropic developer API keys](https://platform.claude.com/docs/en/manage-claude/api-keys), checked 2026-12-29
- [OpenRouter API keys](https://openrouter.ai/docs/guides/overview/auth/api-keys), checked 2026-12-29
