## Before you start

This connects a project to Gemini CLI with a Google sign-in, saved as the file `oauth_creds.json`.

Only a **Gemini Code Assist Standard or Enterprise** licence works. Google's free, AI Pro and AI Ultra accounts do not work: since June 2026 Google no longer lets them use Gemini CLI. Google also stopped selling new Standard and Enterprise plans on 9 October 2026, so this choice is for people who already have a licence. Check Google's end dates below before you rely on it.

The licence is a subscription, so runs are billed through it and not per token. Each licence has a daily request limit. Runs show token counts, not cost. To pay per use instead, choose the **API key** or **Vertex AI** choice.

The agent credential does not change whose name appears on comments and pull requests. That comes from the project's code and board connections.

These steps are written from Google's documents and tested against stand-in Google servers, not checked with a real account.

## Who can do it

- In Agent Desk: a project Owner or Admin.
- At Google: a person who holds a Gemini Code Assist Standard or Enterprise licence. Your Google Cloud billing administrator assigns it. The sign-in belongs to that person, and every run of this agent uses it.

## Install Gemini CLI and sign in

Use your own computer with a browser. Find the ID of the licence's Google Cloud project first: you need it here and in Agent Desk.

1. Install Gemini CLI:

```bash
npm install -g @google/gemini-cli
```

2. Start it with your project ID. On macOS or Linux:

```bash
GOOGLE_CLOUD_PROJECT=your-project-id gemini
```

In Windows PowerShell:

```powershell
$env:GOOGLE_CLOUD_PROJECT="your-project-id"
gemini
```

3. Choose **Sign in with Google** (type `/auth` if you are not asked), and sign in in the browser with the account that holds the licence.

## Add the project ID in Agent Desk

A run needs to know the licence's project. Set `GOOGLE_CLOUD_PROJECT` as a project variable to the licence's Google Cloud project ID: in the project, open **Runners**, pick the runner, open **Environment** and add it under **Environment variables**. Do this for every runner that uses this agent.

## Enter it in Agent Desk

- **oauth_creds.json contents**: the file is `~/.gemini/oauth_creds.json` (Windows: `%USERPROFILE%\.gemini\oauth_creds.json`). Show it with the command below, then copy the whole text, from the first `{` to the last `}`. If it is not there, sign in again with `/auth`.

On macOS or Linux:

```bash
cat ~/.gemini/oauth_creds.json
```

In Windows PowerShell:

```powershell
Get-Content "$env:USERPROFILE\.gemini\oauth_creds.json"
```

The file must hold a `refresh_token`. A file without one cannot be used by a run, and saving it is refused.

| Agent Desk field          | Where to find it                       | Required | Secret |
| ------------------------- | -------------------------------------- | -------- | ------ |
| Name                      | You choose it                          | Yes      | No     |
| Account label             | You choose it, for example Work        | No       | No     |
| oauth_creds.json contents | `~/.gemini/oauth_creds.json`           | Yes      | Yes    |
| Default model             | Pick it on the form, or leave it empty | No       | No     |

The file is secret. After you save it, it is never shown again.

1. In the project, open **Connections**, add a connector and choose Gemini CLI.
2. Enter a **Name**, and under **Authentication** choose **Sign-in file**.
3. Paste the file, pick a **Default model** if you want one and select **Save agent**.

During project setup the form is the **Add your agent** step: pick Gemini CLI under **Agent**, choose **Sign-in file** under **Credential type**, paste the file, pick the **Default model** and select **Continue**. There is no **Name** or **Account label** field there.

## Permissions

There are no scopes to choose. The sign-in lets runs use Gemini CLI with your licence.

## Triggers and people

The agent has no polling or webhook setting, and no provider users to map. Those belong to the project's code and board connections.

## Check that it works

A sign-in file cannot be tested on its own, so the agent shows **Not checkable**. Start a run with this agent and see that it begins to work.

## A run can look like it is still working

A used-up quota, an overloaded service or a wrong model name can leave a run showing as working. So can a sign-in withdrawn during a run. If a run makes no progress, check the run's terminal.

## Expiry, replacing and removing

- Agent Desk renews the sign-in for you. If Google ends the sign-in (for example after you remove the app's access or your licence ends), sign in again, edit the agent, select **Replace** and paste the new file.
- To stop using it, delete the agent on **Connections**. Deleting is refused for the default or only agent, while a spawner names the agent, or while a run still needs it. Then remove the access in your Google account.

## Common errors

| Problem                                 | Fix                                                                                              |
| --------------------------------------- | ------------------------------------------------------------------------------------------------ |
| **A run cannot use this file**          | Paste the whole `oauth_creds.json` file from a Google sign-in; it must include a `refresh_token` |
| A run asks you to sign in or is refused | Check the licence and `GOOGLE_CLOUD_PROJECT`, then sign in again and replace the file            |
| A run keeps showing as working          | Check the run's terminal for a quota, overload, model name or sign-in message                    |
| The sign-in stops being renewed         | Ask your platform admin to check that Google sign-in renewal is set up                           |

This choice has no credential variable, because the sign-in is a file. Do not add `GEMINI_API_KEY` or `GOOGLE_API_KEY` as project variables: they belong to the other choices. The repository's own commands see the run's values too, so connect only repositories you trust with them.

## Official docs

- [Gemini CLI authentication](https://github.com/google-gemini/gemini-cli/blob/main/docs/get-started/authentication.mdx), checked 2026-12-30
- [Gemini Code Assist for individuals: end of access](https://developers.google.com/gemini-code-assist/docs/deprecations/code-assist-individuals), checked 2026-12-30
- [Standard and Enterprise end dates](https://docs.cloud.google.com/gemini/docs/codeassist/sunset), checked 2026-12-30
- [Request a Gemini Code Assist licence](https://docs.cloud.google.com/gemini/docs/codeassist/request-license), checked 2026-12-30
