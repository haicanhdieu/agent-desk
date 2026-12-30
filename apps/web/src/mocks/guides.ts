import type { ProviderDto } from '@agentdesk/contracts';
import type { LoginPluginView } from '@/features/platform/loginMethodViews';
import { agentKindViews } from '@/mocks/agent';
import { loginPlugins } from '@/mocks/dto/loginMethods';
import { MOCK_PUBLIC_ORIGIN, providerFixtures } from '@/mocks/dto/providers';
import type { AgentKindView } from '@/mocks/types';

// Sample guides for stories. The real text ships with each plugin; `<PUBLIC_ORIGIN>` arrives filled from the server.

/** The guide of each connect method, by `<provider>/<method>`. A method with no entry has no guide. */
export const connectGuides: Partial<Record<string, string>> = {
  'github/app': `## Before you start

You create a GitHub App for this project. Comments and pull requests show the App's name. For a quick setup that acts as you, use the personal access token choice instead.

Menu paths on GitHub in this guide are (to be checked).

## 1. Create the App

1. Open [New GitHub App](https://github.com/settings/apps/new): **Settings**, **Developer settings**, **GitHub Apps**, **New GitHub App**. For organization repositories, create it under the organization, or allow installation on any account.
2. Fill in these values.

| Setting | Value |
| ------- | ----- |
| Homepage URL | \`${MOCK_PUBLIC_ORIGIN}\` |
| Callback URL (only with Client ID and secret) | \`${MOCK_PUBLIC_ORIGIN}/api/connections/github/callback\` |
| Setup URL (optional) | \`${MOCK_PUBLIC_ORIGIN}/api/connections/github/callback\` |
| Webhook | off for now |

Without the Setup URL, Agent Desk finds the installation itself. The sign-in URL of a GitHub login method is a different URL.

3. Under **Repository permissions** set Contents, Issues and Pull requests to **Read and write**. Metadata is read-only.
4. Under **Organization permissions** set Members to **Read-only**.

## 2. Get each value

- **App ID:** the App's **General** page, the number next to **App ID**. It is not the Client ID. It stays on that page.
- **App slug:** the last part of \`https://github.com/apps/<your-app-slug>\`, not the display name.
- **Private key:** on **General**, under **Private keys**, choose **Generate a private key**. A \`.pem\` file downloads. Upload that file. If you lose it, generate a new one.
- **Client ID (optional):** on **General**. Leaving Client ID and secret empty is simplest.
- **Client secret (optional):** **Generate a new client secret** and copy it at once; GitHub shows it only once (to be checked).

## 3. Install the App

GitHub opens in a new tab. Select the account and repositories, then install. An organization owner may have to approve it; keep the Agent Desk page open.

## 4. Webhook secret

After connecting, open **Configure webhook** on the connection, choose **Generate**, and paste the secret and the Webhook URL into the App. Subscribe to **Issue comments**.

## If it does not work

- **\`redirect_uri\` error:** the App's Callback URL is not exactly the one above.
- **Slug does not match:** copy the slug from the App's address.
- **Key refused:** upload the \`.pem\` file, not the client secret.
- **Waiting for approval:** ask an organization owner to approve the install.
- **Repository missing:** add it to the App's installation.

## Official docs

- [Creating a GitHub App](https://docs.github.com/en/apps/creating-github-apps), checked (to be checked)
- [Private keys](https://docs.github.com/en/apps/creating-github-apps/authenticating-with-a-github-app/managing-private-keys-for-github-apps), checked (to be checked)
`,
  'github/pat': `## Before you start

Agent Desk acts as you: comments and pull requests show your login. For a bot name, use the GitHub App choice instead.

Menu paths on GitHub in this guide are (to be checked).

## Fine-grained token (recommended)

1. Open [New fine-grained token](https://github.com/settings/personal-access-tokens/new).
2. Enter a name and an expiry. Choose the **Resource owner** and the repositories.
3. Under **Repository permissions** set Contents, Issues and Pull requests to **Read and write**. Metadata (read) is added by GitHub.
4. Choose **Generate token** and copy it at once. GitHub shows it only once.

## Classic token

Open [Tokens (classic)](https://github.com/settings/tokens), generate a token, tick \`repo\`, and copy it at once.

Fine-grained tokens do not work for every case, for example outside collaborators or several organizations. If the token cannot see a repository, use the GitHub App choice.

## Paste it

Paste the token into **Personal access token**. If you did not copy it, generate a new one.

## Webhook (optional, needs repository admin)

In the repository, open **Settings**, **Webhooks**, **Add webhook**. Take the Webhook URL from **Configure webhook** on the connection, choose **Generate** there for the secret, set Content type to \`application/json\` and select **Issue comments**.

## If it does not work

- **Not enough permission:** check the three permissions, or \`repo\`.
- **Waiting for approval:** an organization owner must approve the token.
- **Repository missing:** add it to the token's repository access.

## Official docs

- [Managing personal access tokens](https://docs.github.com/en/authentication/keeping-your-account-and-data-secure/managing-your-personal-access-tokens), checked (to be checked)
`,
  'gitlab/bot': `## Before you start

Agent Desk acts as a bot: comments and merge requests show the bot's name. To act as yourself, use the personal access token choice instead.

Menu paths on GitLab in this guide are (to be checked).

## Create one token

Every token needs the \`api\` and \`write_repository\` scopes. GitLab shows a token only once, so copy it at once. If you lose it, create a new one.

- **Project access token** (you need the Maintainer or Owner role): in the project, **Settings**, **Access tokens**, **Add new token**. Set the role to **Developer**, then **Create project access token**. On gitlab.com it needs Premium or Ultimate.
- **Service account token:** open the service account and create a personal access token for it. Who can do this, the exact page and the plan: (to be checked). Add the account to the project as **Developer**.
- **Group access token** (you need the Owner role): in the group, **Settings**, **Access tokens**. It connects, but **runs cannot use it**. On gitlab.com it needs Premium or Ultimate.

## Paste it

Paste the token into **Access token**.

## Webhook (optional)

Needs GitLab 19.1 or later; on an older GitLab use polling. You need the Maintainer or Owner role.

1. In Agent Desk, open **Configure webhook** on the connection and copy the Webhook URL.
2. In the GitLab project, open **Settings**, **Webhooks**, add a webhook and paste the URL.
3. Choose **Generate signing token** and copy it at once; GitLab shows it only once. It starts with \`whsec_\`.
4. Tick **Comments** and **Confidential comments**, and **Enable SSL verification**. Save.
5. Paste the signing token into **Configure webhook** and save.

**Warning:** a reply to a command written in an internal note can be read by everyone who can see the issue.

## Self-hosted GitLab

Its address must be \`https://\` and publicly reachable. See the [GitLab setup runbook](https://github.com/haicanhdieu/agent-desk/blob/main/docs/runbooks/connect-gitlab.md).

## If it does not work

- **Scope missing:** create a token with both scopes.
- **Expired or revoked:** create a new token.
- **Wrong kind of token:** a personal token goes in the personal access token choice.

## Official docs

- [Project access tokens](https://docs.gitlab.com/user/project/settings/project_access_tokens/), checked (to be checked)
- [Service accounts](https://docs.gitlab.com/user/profile/service_accounts/), checked (to be checked)
`,
  'gitlab/pat': `## Before you start

Agent Desk acts as you: comments and merge requests show your name. For a bot name, use the bot account choice instead. The gitlab.com plan needed: (to be checked).

Menu paths on GitLab in this guide are (to be checked).

## Create your token

1. Open [Personal access tokens](https://gitlab.com/-/user_settings/personal_access_tokens): your avatar, **Edit profile**, **Access**, **Personal access tokens**. On a self-hosted GitLab open the same page on your own host.
2. Choose **Legacy token**, enter a name and an expiry date.
3. Tick \`api\` and \`write_repository\`.
4. Generate the token and copy it at once. GitLab shows it only once. If you lose it, create a new one.

## Paste it

Paste the token into **Personal access token**.

## Webhook (optional)

Needs GitLab 19.1 or later; on an older GitLab use polling. You need the Maintainer or Owner role.

1. In Agent Desk, open **Configure webhook** on the connection and copy the Webhook URL.
2. In the GitLab project, open **Settings**, **Webhooks**, add a webhook and paste the URL.
3. Choose **Generate signing token** and copy it at once; GitLab shows it only once. It starts with \`whsec_\`.
4. Tick **Comments** and **Confidential comments**, and **Enable SSL verification**. Save.
5. Paste the signing token into **Configure webhook** and save.

**Warning:** a reply to a command written in an internal note can be read by everyone who can see the issue.

## Self-hosted GitLab

Its address must be \`https://\` and publicly reachable. See the [GitLab setup runbook](https://github.com/haicanhdieu/agent-desk/blob/main/docs/runbooks/connect-gitlab.md).

## If it does not work

- **Scope missing:** create a token with both scopes.
- **Expired or revoked:** create a new token.
- **Wrong kind of token:** a project, group or service account token goes in the bot account choice.

## Official docs

- [Personal access tokens](https://docs.gitlab.com/user/profile/personal_access_tokens/), checked (to be checked)
`,
  'jira/api-token': `## Before you start

Jira is a board only, and Atlassian Cloud only. Agent Desk acts as the account that owns the token; a bot account is best.

## Get each value

- **Jira site:** open Jira and copy the start of the address bar, for example \`https://your-team.atlassian.net\`, with no path.
- **Account email:** the email of the Atlassian account that owns the token (your Atlassian profile (to be checked)).
- **API token:** open [API tokens](https://id.atlassian.com/manage-profile/security/api-tokens), choose **Create API token**, name it, pick an expiry, create it and **Copy**. It is shown only once; if you lose it, create a new one. A scoped token needs \`read:jira-work\`, \`read:jira-user\` and \`write:jira-work\`.

## Webhook (optional, needs Administer Jira)

1. Open **Configure webhook** on the connection, copy the Webhook URL and choose **Generate** for the secret.
2. In Jira, open **Settings**, **System**, **WebHooks** (to be checked), create a webhook with that URL and secret, and tick only **Comment created**.

## If it does not work

- **Email or token refused:** check both. Jira does not say which one is wrong.
- **Account will not be let in:** it may be locked by a CAPTCHA. Sign in to Jira in a browser, then try again.
- **Site address refused:** remove any path or port.

## Official docs

- [Manage API tokens](https://support.atlassian.com/atlassian-account/docs/manage-api-tokens-for-your-atlassian-account/), checked (to be checked)
`,
  'trello/api-key': `## Before you start

Trello is a board only. Agent Desk acts as the account that creates the token; a bot account is best.

Menu paths on Trello in this guide are (to be checked).

## 1. Create an app

1. Open [Trello apps](https://trello.com/apps/admin) and choose **New**.
2. Pick **My app doesn't use Power-up capabilities**, fill in the form and create it.

## 2. Get each value

- **API key:** open the app's **Trello Auth** tab and choose **Generate a new API Key**. Copy it. It stays on that tab.
- **Allowed origins:** on the same tab add \`${MOCK_PUBLIC_ORIGIN}\`.
- **API secret:** the **Secret** on the same tab. If you cannot see it, ask the app's owner.
- **API token:** in Agent Desk, type the API key, choose **Create token on Trello**, then **Allow**, and copy the token. The Secret is not the token. If you lose it, create it again.

## Webhook (optional)

Choose **Configure webhook** on the connection. Agent Desk creates it; there is no webhook secret to paste.

## If it does not work

- **Token refused:** you pasted the Secret. Create the token with **Create token on Trello**.
- **Board missing:** the board is closed or not shared with the account.
- **Webhook not created:** Trello cannot reach \`${MOCK_PUBLIC_ORIGIN}\`.

## Official docs

- [API introduction](https://developer.atlassian.com/cloud/trello/guides/rest-api/api-introduction/), checked (to be checked)
`,
};

/** The guide of each credential choice, by `<provider>/<type>`; `none` is no credential chosen. */
export const agentGuides: Partial<Record<string, string>> = {
  'claude/oauth_token': `## Before you start

Runs are billed to your Claude subscription (Pro, Max, Ultra, Team or Enterprise). To pay per use, choose **API key** instead.

## Get the token

1. In a terminal run:

\`\`\`bash
claude setup-token
\`\`\`

2. Approve in the browser.
3. Copy the token that the terminal prints. It is shown only once and is not saved on your machine. It lasts one year.
4. Paste it into **Subscription token**. It is secret and never shown again after saving.

## If it does not work

- **Command not found, or \`setup-token\` unknown:** install or update Claude Code.
- **Token lost:** run the command again.

**API address** is optional. Leave it empty for Anthropic. If you fill it in, it must be a public \`https\` address.

## Official docs

- [Claude Code authentication](https://code.claude.com/docs/en/authentication), checked 2026-12-29
`,
  'claude/api_key': `## Before you start

Runs are billed per token to your Anthropic account. To use a subscription, choose **Subscription token** instead.

## Get the key

1. Open [API keys in the Anthropic Console](https://console.anthropic.com/settings/keys) (to be checked).
2. Create a key (to be checked) and copy it at once. Whether it is shown only once: (to be checked).
3. Paste it into **API key**. It is secret and never shown again after saving.

If you lost the key, or you cannot create one, create a new key or ask your Anthropic account admin.

**API address** is optional. Leave it empty for Anthropic. If you fill it in, it must be a public \`https\` address.

## Official docs

- [Claude Code authentication](https://code.claude.com/docs/en/authentication), checked 2026-12-29
`,
  'codex/auth_json': `## Before you start

Runs use your ChatGPT plan. To pay per use, choose **API key** instead. The model **GPT-5.5** works only with an API key.

You make a separate sign-in, in its own folder, only for Agent Desk.

## 1. Install Codex

\`\`\`bash
npm install -g @openai/codex
\`\`\`

## 2. Sign in

macOS and Linux:

\`\`\`bash
mkdir -p ~/.codex-agentdesk && CODEX_HOME=~/.codex-agentdesk codex -c 'cli_auth_credentials_store="file"' login
\`\`\`

Windows PowerShell (to be checked):

\`\`\`powershell
$env:CODEX_HOME="$env:USERPROFILE\\.codex-agentdesk"
New-Item -ItemType Directory -Force $env:CODEX_HOME
codex -c 'cli_auth_credentials_store="file"' login
\`\`\`

On a machine with no browser, first turn on device code login in ChatGPT settings, then add \`--device-auth\`:

\`\`\`bash
CODEX_HOME=~/.codex-agentdesk codex -c 'cli_auth_credentials_store="file"' login --device-auth
\`\`\`

## 3. Show the file

The file is \`~/.codex-agentdesk/auth.json\` (Windows: \`%USERPROFILE%\\.codex-agentdesk\\auth.json\`). Do **not** paste the one in \`.codex\`.

macOS and Linux:

\`\`\`bash
cat ~/.codex-agentdesk/auth.json
\`\`\`

Windows PowerShell:

\`\`\`powershell
Get-Content "$env:USERPROFILE\\.codex-agentdesk\\auth.json"
\`\`\`

## 4. Paste it

Copy the **whole** file and paste it into **auth.json contents**. It is secret and never shown again after saving.

Do not use or copy this same ChatGPT sign-in anywhere else: its token changes when it is refreshed, and one copy stops working.

## If the file is not there

Run the sign-in command of step 2 again, then check:

\`\`\`bash
CODEX_HOME=~/.codex-agentdesk codex login status
\`\`\`

\`\`\`powershell
$env:CODEX_HOME="$env:USERPROFILE\\.codex-agentdesk"
codex login status
\`\`\`

You do not need to edit \`config.toml\`. Do not run a plain \`codex logout\`.

## If runs do not work

- The file must be a **ChatGPT sign-in** (tokens with a refresh token). A file without a refresh token is saved, but runs fail at start.
- A file from an API key sign-in does not work. Use the **API key** choice.

## Official docs

- [Codex authentication](https://learn.chatgpt.com/docs/auth), checked 2026-12-29
- [Sign-in file for automation](https://learn.chatgpt.com/docs/auth/ci-cd-auth), checked 2026-12-29
`,
  'codex/api_key': `## Before you start

Runs are billed per token to your OpenAI API account. To use your ChatGPT plan, choose **Sign-in file** instead. The model **GPT-5.5** works only with an API key.

## Get the key

1. Open [OpenAI API keys](https://platform.openai.com/api-keys).
2. Choose **Create new secret key** (to be checked) and copy it at once; it is shown only once (to be checked).
3. Paste it into **API key**. It is secret and never shown again after saving.

If you lost the key, create a new one. If you cannot create one, ask your OpenAI organization owner.

## Official docs

- [Codex authentication](https://learn.chatgpt.com/docs/auth), checked 2026-12-29
`,
  'opencode/auth_json': `## Before you start

Each provider in the file bills you: a ChatGPT sign-in uses your plan, API keys for OpenAI, Anthropic and OpenRouter are billed per use. To use your own endpoint, choose **API endpoint and key** instead.

You sign in to a separate folder, only for Agent Desk. You never look for an \`auth.json\`: you **export** the file.

## 1. Install OpenCode v2

\`\`\`bash
curl -fsSL https://opencode.ai/v2/install | bash
\`\`\`

or:

\`\`\`bash
npm install -g @opencode/cli
\`\`\`

Windows: download the zip from the [OpenCode v2 docs](https://opencode.ai/v2/docs/). The old \`opencode-ai\` package cannot export.

## 2. Sign in

Run one command for each provider you want. One login per provider is active.

**ChatGPT sign-in.** Choose **Codex browser (legacy)** or **Codex device code (legacy)**, not "Sign in with ChatGPT":

\`\`\`bash
XDG_DATA_HOME=~/.opencode-agentdesk opencode auth login --standalone openai
\`\`\`

**API keys.** Paste the key when asked:

\`\`\`bash
XDG_DATA_HOME=~/.opencode-agentdesk opencode auth login --standalone openai --method key
XDG_DATA_HOME=~/.opencode-agentdesk opencode auth login --standalone anthropic --method key
XDG_DATA_HOME=~/.opencode-agentdesk opencode auth login --standalone openrouter --method key
\`\`\`

Where to create a key: [OpenAI](https://platform.openai.com/api-keys), [Anthropic Console](https://console.anthropic.com/settings/keys) (to be checked), [OpenRouter](https://openrouter.ai/settings/keys) (to be checked). Copy each key at once.

Windows PowerShell (to be checked): set the folder once, then run the same commands without the \`XDG_DATA_HOME=...\` part:

\`\`\`powershell
$env:XDG_DATA_HOME="$env:USERPROFILE\\.opencode-agentdesk"
opencode auth login --standalone openai
\`\`\`

## 3. Export the file

One provider:

\`\`\`bash
XDG_DATA_HOME=~/.opencode-agentdesk opencode auth export --standalone openai > credentials.json
\`\`\`

\`\`\`bash
XDG_DATA_HOME=~/.opencode-agentdesk opencode auth export --standalone anthropic > credentials.json
\`\`\`

\`\`\`bash
XDG_DATA_HOME=~/.opencode-agentdesk opencode auth export --standalone openrouter > credentials.json
\`\`\`

Several providers: leave out the name. The folder holds only the logins you made for Agent Desk.

\`\`\`bash
XDG_DATA_HOME=~/.opencode-agentdesk opencode auth export --standalone > credentials.json
\`\`\`

## 4. Paste it

1. Show the file and copy the **whole** text. It starts with \`[\`.

\`\`\`bash
cat credentials.json
\`\`\`

2. Paste it into **Credentials file**. It is secret and never shown again after saving.
3. Delete the file:

\`\`\`bash
rm credentials.json
\`\`\`

Do not use or copy this same ChatGPT sign-in anywhere else: its token changes when it is refreshed, and one copy stops working.

## If the export fails

- **Unknown command:** your OpenCode is an old version. Install v2.
- **The file is \`[]\`:** you are not signed in in that folder. Check that every command had the folder:

\`\`\`bash
XDG_DATA_HOME=~/.opencode-agentdesk opencode auth list --standalone
\`\`\`

There is no \`auth.json\` to copy.

## Official docs

- [OpenCode v2](https://opencode.ai/v2/docs/), checked 2026-12-29
- [Commands](https://opencode.ai/v2/docs/cli/commands/), checked 2026-12-29
- [Providers](https://opencode.ai/v2/docs/cli/providers), checked 2026-12-29
`,
  'opencode/api_key': `## Before you start

The owner of the endpoint bills you. To use a ChatGPT sign-in or OpenAI, Anthropic or OpenRouter keys, choose **Credentials file** instead.

## Get each value

Ask the operator of the endpoint for all three.

- **API endpoint:** an OpenAI-compatible **chat completions** address on public \`https\`. \`localhost\` and endpoints that only offer \`/v1/responses\` do not work.
- **API key:** the key the operator gives you. Copy it at once; whether it is shown only once depends on the operator. It is secret and never shown again after saving.
- **Default model:** the model id the endpoint serves, for example \`qwen3-coder\`.

If you lost the key, ask the operator for a new one.

## Official docs

- [OpenCode providers](https://opencode.ai/v2/docs/cli/providers), checked 2026-12-29
`,
  'opencode/none': `## Use OpenCode without signing in

There is nothing to paste. Leave the credential empty. Runs use the free models, at no charge.

To use your own account or endpoint, select **Credentials file** or **API endpoint and key** to see its guide.

## Official docs

- [OpenCode providers](https://opencode.ai/v2/docs/cli/providers), checked 2026-12-29
`,
};

/** The guide of each login plugin. It keeps `<slug>`: the form fills it with the slug on screen. */
export const loginGuides: Partial<Record<string, string>> = {
  github: `## Before you start

Create a GitHub **OAuth App**. It is not the GitHub App of a project, and its URL differs from the connections callback.

People also need a verified email at GitHub and an invitation.

Menu paths in the GitHub console are (to be checked).

## Steps

1. Open [Developer settings](https://github.com/settings/developers), **OAuth Apps**, **New OAuth App**.
2. Set **Homepage URL** to \`${MOCK_PUBLIC_ORIGIN}\` and **Authorization callback URL** to \`${MOCK_PUBLIC_ORIGIN}/auth/callback/<slug>\`. Register the application.
3. **Client ID:** copy it from the app's page.
4. **Client secret:** choose **Generate a new client secret** and copy it at once; it is shown only once (to be checked). If you lose it, generate a new one.

The client secret is secret and never shown again after saving.

## Official docs

- [Creating an OAuth app](https://docs.github.com/en/apps/oauth-apps/building-oauth-apps/creating-an-oauth-app), checked (to be checked)
`,
  gitlab: `## Before you start

Create a GitLab application.

People also need a verified email at GitLab and an invitation.

Menu paths in the GitLab console are (to be checked).

## Steps

1. In GitLab open **Preferences**, **Applications**, **Add new application**.
2. Set **Redirect URI** to \`${MOCK_PUBLIC_ORIGIN}/auth/callback/<slug>\`, tick \`read_user\` and keep **Confidential** on. Save.
3. **Application ID** and **Secret:** copy them from the application's page. If the secret is no longer shown, renew it (to be checked).
4. **GitLab address:** leave empty for gitlab.com. For a self-hosted GitLab, enter its \`https\` address.

The client secret is secret and never shown again after saving.

## Official docs

- [GitLab as an OAuth provider](https://docs.gitlab.com/ee/integration/oauth_provider.html), checked (to be checked)
`,
  google: `## Before you start

Create an OAuth client in Google Cloud.

People also need a verified email at Google and an invitation.

Menu paths in the Google console are (to be checked).

## Steps

1. In [Google Cloud](https://console.cloud.google.com/apis/credentials) open **APIs and Services**, **Credentials**.
2. **Create credentials**, **OAuth client ID**, type **Web application**.
3. Add \`${MOCK_PUBLIC_ORIGIN}/auth/callback/<slug>\` as an **Authorized redirect URI** and create it.
4. **Client ID** and **Client secret:** copy both at once. Whether the secret can be shown again: (to be checked). If you lose it, create a new secret.

The client secret is secret and never shown again after saving.

## Official docs

- [OpenID Connect](https://developers.google.com/identity/protocols/oauth2/openid-connect), checked (to be checked)
`,
  keycloak: `## Before you start

Create a client in your Keycloak realm. You need admin rights on it, or ask your Keycloak admin.

People also need a verified email at Keycloak and an invitation.

Menu paths in the Keycloak console are (to be checked).

## Steps

1. In the admin console open your realm, then **Clients**, **Create client**.
2. Turn **Client authentication** on and keep the standard flow on.
3. Set **Valid redirect URIs** to \`${MOCK_PUBLIC_ORIGIN}/auth/callback/<slug>\`. Save.
4. **Keycloak address:** the server address, without the \`/realms\` part.
5. **Realm:** the realm's name. **Client ID:** the name you gave the client.
6. **Client secret:** the client's **Credentials** tab. If it is not there, **Client authentication** is off.

The client secret is secret and never shown again after saving.

## Official docs

- [Keycloak OIDC clients](https://www.keycloak.org/docs/latest/server_admin/#_oidc_clients), checked (to be checked)
`,
  oidc: `## Before you start

Create an OpenID Connect client for a web application, with the authorization code flow. Your provider's admin may have to do it.

People also need a verified email at your identity provider and an invitation.

Menu paths in the your identity provider console are (to be checked).

## Steps

1. In your identity provider create the client.
2. Set its redirect URI to \`${MOCK_PUBLIC_ORIGIN}/auth/callback/<slug>\`.
3. Allow the \`openid\`, \`email\` and \`profile\` scopes.
4. **Issuer URL:** open the provider's discovery address, which ends in \`/.well-known/openid-configuration\`, and copy the \`issuer\` value.
5. **Client ID** and **Client secret:** copy them from the client's page. If the secret is no longer shown, create a new one (to be checked).

The client secret is secret and never shown again after saving.

## Official docs

- [OpenID Connect discovery](https://openid.net/specs/openid-connect-discovery-1_0.html), checked (to be checked)
`,
};

export const longGuide = `${connectGuides['github/app'] ?? ''}
## A long line

\`\`\`bash
${/* @__PURE__ */ agentGuides['codex/auth_json']?.match(/^mkdir.*$/m)?.[0] ?? ''}
\`\`\`

| Permission | Access | Needed for | Where to set it | What fails without it |
| ---------- | ------ | ---------- | --------------- | --------------------- |
| Contents | Read and write | Cloning and pushing branches | Repository permissions | The run cannot start |
| Pull requests | Read and write | Opening the change request | Repository permissions | No pull request is opened |

The full address is \`${MOCK_PUBLIC_ORIGIN}/api/connections/github/callback?state=a-very-long-value-that-has-no-place-to-break-on-a-narrow-screen\`.
`;

/** The provider fixtures with a long sample guide per method. */
export const guidedProviderFixtures: ProviderDto[] = /* @__PURE__ */ providerFixtures.map((p) => ({
  ...p,
  connect: p.connect.map((m) => ({ ...m, guide: connectGuides[`${p.id}/${m.id}`] })),
}));

export const guidedLoginPlugins: LoginPluginView[] = /* @__PURE__ */ loginPlugins.map((p) => {
  const guide = loginGuides[p.id];
  return { ...p, ...(guide !== undefined && { guide }) };
});

/** The agent kinds with a long sample guide for each credential choice. */
export const agentKindViewsGuided: AgentKindView[] = /* @__PURE__ */ agentKindViews.map((k) => ({
  ...k,
  credentialTypes: k.credentialTypes.map((t) => ({ ...t, guide: agentGuides[`${k.kind}/${t.type}`] ?? t.guide })),
  ...(k.credentialOptional && { noCredentialGuide: agentGuides[`${k.kind}/none`] }),
}));
