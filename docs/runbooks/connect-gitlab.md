# Connect GitLab to a deployed Agent Desk

Set up GitLab so people can connect repositories and boards (issues) from GitLab and start runs from GitLab comments, in a deployed Agent Desk. GitLab is connected with a pasted access token, in one of two ways. There is no OAuth application and no `GITLAB_CLIENT_*` setting ([ADR-0105](../adr/0105-provider-plugins-and-connections.md)).

**Applies to:** a deployed Agent Desk reachable on a public `https://` address. Write that address as `https://<your-agent-desk-host>`. For a laptop and the fake provider, see [local-dev.md](local-dev.md) instead.

The step-by-step guides for project admins are [Connect GitLab with a bot account](../../plugins/gitlab-scm/docs/user-guides/connect-gitlab-bot.md) and [Connect GitLab with a personal access token](../../plugins/gitlab-scm/docs/user-guides/connect-gitlab-token.md).

## What you need

| What a person wants to do                                      | What it needs                                                                                                                                  |
| -------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------- |
| Connect GitLab, list repositories and boards, create a project | A pasted access token (section 3)                                                                                                              |
| Receive comments by polling                                    | The token only                                                                                                                                 |
| Receive comments by webhook                                    | The token, GitLab 19.1 or later, and a webhook you create in GitLab with a signing token (see [Webhooks and polling](#webhooks-and-polling))   |
| **Start a run from a comment**                                 | The commenter's GitLab account mapped to an Agent Desk user by an admin (section 5). An unmapped comment is ignored (`ignored_owner_unlinked`) |

## Two ways to connect

| Method                    | Whose name GitLab shows on comments and merge requests | Token to paste                                              |
| ------------------------- | ------------------------------------------------------ | ----------------------------------------------------------- |
| **Bot account**           | The bot's name                                         | A service account token, or a project or group access token |
| **Personal access token** | Your login                                             | Your own personal access token                              |

When the GitLab project is both the board and the code connection, Agent Desk takes comments from the connected account as its own, so with a personal token every comment its owner writes counts as the desk's own. When the board has its own connection, that person's `/command` and `/reply` take the person path once their GitLab account is linked. Prefer **Bot account**. Commits are authored by the run owner (their mapped GitLab account on this connection, else their Agent Desk name and email, else the bot).

### Personal tokens and runs

Runs and setup tests accept a personal access token; there is no setting for it. **Security risk:** a run reads untrusted code and ticket text. With the broker on, the token stays out of the run pod, but while the run lives the agent can act with it, on the routes the broker allows, as the person who owns it ([ADR-0107](../adr/0107-run-sandbox-and-secrets.md)). Prefer **Bot account** with a service account token or a project access token.

## 1. What you need first

- [ ] The public address of Agent Desk, with `https://` and no trailing slash, equal to the operator's `PUBLIC_ORIGIN`.
- [ ] For a self-hosted GitLab: its address, which **must start with `https://`**. The plugin refuses any other scheme, and an address with a query, a `#` part, or a user name or password in it. A path prefix is allowed. The host must resolve to a public address: the plugin's guarded requests refuse localhost, private, loopback and link-local addresses, so a GitLab on a private network cannot be connected (there is no allow-list). Leave `GITLAB_BASE_URL` empty for gitlab.com.
- [ ] A token to paste (section 3). For **Bot account**, a service account, project or group access token. Use a dedicated bot, not a person, when the board shares the code connection.

## 2. What the operator does

1. Set `GITLAB_BASE_URL` (self-hosted only; empty means `https://gitlab.com`) on **both the api and the worker**. There are no other GitLab variables.
2. Add the GitLab plugin ids to `PROVIDER_PLUGINS`, a comma-separated list. Use `gitlab-code` for repositories and `gitlab-board` for issues. Keep the ids already there. Example:

   ```sh
   PROVIDER_PLUGINS=github-code,github-board,claude-agent,codex-agent,opencode-agent,gemini-cli-agent,github-copilot-cli-agent,gitlab-code,gitlab-board
   ```

3. Check `PUBLIC_ORIGIN` equals the address you use in the browser.
4. Restart the api and the worker. Each builds its provider list once, when it starts.

## 3. Create the token

- **Scopes:** tick **`api`** and **`write_repository`**. Agent Desk reads and writes issues and merge requests and commits files over the REST API. Connect refuses a token that lacks either scope, an expired or revoked token, and a token of the wrong kind for the method you chose. A token with no expiry date is accepted.
- **Role:** give a project or group access token the **Developer** role. Maintainer is only for whoever adds the webhook in GitLab: GitLab says creating a project webhook needs the Maintainer or Owner role ([Webhooks](https://docs.gitlab.com/user/project/integrations/webhooks/)). Without that role you cannot add the hook, so use polling.
- **Project token:** in the project, **Settings** > **Access tokens** > **Add new token**, then **Create project access token** ([project access tokens](https://docs.gitlab.com/user/project/settings/project_access_tokens/)).
- **Group token (not for runs):** a group access token reaches every repository in the group, so a run is refused one (its bot user is `group_<id>_bot`); use a project token or a service account token for a connection that starts runs (a [personal token](#personal-tokens-and-runs) also works). In the group, **Settings** > **Access tokens** > **Add new token**, then **Create group access token** ([group access tokens](https://docs.gitlab.com/user/group/settings/group_access_tokens/)).
- **Personal token:** your profile, **Access tokens** ([personal access tokens](https://docs.gitlab.com/user/profile/personal_access_tokens/)).
- **Plan:** on gitlab.com, project and group access tokens need a Premium or Ultimate subscription. On a self-managed GitLab any license works.

## 4. Connect and check

You need an Agent Desk account that may create connections (`connection:create`).

1. Open a project's **Connections** page (`https://<your-agent-desk-host>/o/<your-org-slug>/p/<project-id>/desk/connections`). Select **Add connector**, and in the picker that opens choose **GitLab**.
2. Choose **Bot account** or **Personal access token**, select **Continue**, paste the token, and select **Connect**.

What you should see: a **Connected GitLab.** toast and a connection row. It is named after the project or group path (a project or group token) or the username (a service account or personal token). The row shows the token kind, its scopes and its expiry (or "Never").

If connect refuses the token, the field shows one message for the method you chose: check the scopes, the expiry, and that the token matches the method.

3. Start creating a project. Choose GitLab as the repository source and pick the connection: the list shows your GitLab projects where you have at least the Developer role. Choose GitLab as the board: the list shows your GitLab projects where you are a member.

Replacing a token with another of the same identity (same project, group or user) keeps the connection, its user mappings and its webhook setup. A token of another identity is refused (409).

## 5. Map provider users

A comment starts a run only when its author is mapped to an Agent Desk user.

1. On the project's **Connections** page, open the menu of the GitLab connection and choose **Provider users**. You need `connection-user-mapping:read`; adding and removing needs `:create` and `:delete`.
2. Select **Add mapping**, choose the GitLab user (search the list, or **Enter a login or id**), choose the Agent Desk user, and select **Save**.
3. Bots, project access token users and deleted accounts cannot be mapped.

## 6. Verify a run starts

1. Polling check: on the project's **Sources** page (`https://<your-agent-desk-host>/o/<your-org-slug>/p/<project-id>/desk/sources`) select **Edit** on the Repository block, choose **Polling** with the shortest interval and **Save repository**. As a mapped GitLab user, post a comment that starts a run on an issue or merge request of a throwaway GitLab project. The run starts on the next poll.
2. Webhook check: complete **Configure webhook** (below), select **Edit** on that side of the same **Sources** page, choose **Webhook** and save (each side has its own trigger mode), then post a comment as a mapped user: the run starts at once. With an unmapped user nothing starts.

## Webhooks and polling

Webhooks need **GitLab 19.1 or later**, which signs deliveries with a signing token. On an older GitLab use **Polling**.

You create the webhook by hand. Agent Desk creates and checks no hook at GitLab ([ADR-0106](../adr/0106-ticket-intake-and-triggers.md)).

1. On **Connections**, open the `...` menu of the GitLab connection and choose **Configure webhook** (needs `connection:create`). Copy the **Webhook URL**: `https://<your-agent-desk-host>/webhooks/gitlab/<org id>/<connection id>`.
2. In GitLab, open the project's **Settings** > **Webhooks** and add a webhook. Paste the Webhook URL into **URL**.
3. Select **Generate signing token** and copy the token. GitLab shows it only once. It starts with `whsec_`.
4. Under **Trigger**, tick **Comments** and **Confidential comments**. Comments are the only events Agent Desk uses; system notes, edited comments and all other events are ignored. The author must be a project member with at least the Developer role to count as trusted.
5. Under **SSL verification**, tick **Enable SSL verification**, and save the webhook in GitLab.
6. Back in the dialog, paste the signing token into **Signing token** and select **Save**. There is no Generate button: GitLab issues the token. A value that does not look like a signing token (`whsec_` and base64) is refused. Saving a new token replaces the old one, so paste the new one into GitLab's hook too.

What Agent Desk checks: each delivery carries `webhook-id`, `webhook-timestamp` and `webhook-signature` headers. Agent Desk verifies the signature with the signing token in constant time and refuses a timestamp more than 300 seconds off. A delivery with no or a wrong signature gets 401 and nothing is recorded. The `webhook-id` is the delivery id, so a retry is not counted twice.

- **Ready:** the connection counts as webhook-ready once the dialog is saved. Until then **Webhook** is disabled in each side's Edit pane on **Sources**, which says it is not set up and offers **Set up webhook**; **Polling** is available.
- **Internal notes warning:** with **Confidential comments** ticked, a `/command` in an internal note written by a mapped Developer can start a run, and Agent Desk's reply is an ordinary comment that everyone who can see the issue or merge request can read; the finish reply can carry the end of the run output. Polling reads internal notes too. Confidential comments are also what delivers comments on confidential issues.
- **Reach:** GitLab must be able to reach `https://<your-agent-desk-host>`. On a self-managed GitLab, requests to local network addresses are blocked by default. If Agent Desk is on one, an administrator must go to **Admin** > **Settings** > **Network**, expand **Outbound requests**, and select **Allow requests to the local network from webhooks and integrations** ([webhook security](https://docs.gitlab.com/security/webhooks/)). If the hook still cannot reach Agent Desk, use **Polling**.

## Troubleshooting

| Symptom                                                              | Cause and fix                                                                                                                                                                                                                       |
| -------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| No GitLab card on Connections                                        | `PROVIDER_PLUGINS` has neither `gitlab-code` nor `gitlab-board`, or the api was not restarted. Add the ids and restart.                                                                                                             |
| Api will not start, error about unknown plugins                      | A typo in `PROVIDER_PLUGINS`. Valid ids are `gitlab-code` and `gitlab-board`.                                                                                                                                                       |
| The whole GitLab plugin is unavailable                               | `GITLAB_BASE_URL` is not a valid `https://` address (http, a query, a `#`, or credentials in it). Fix the value.                                                                                                                    |
| Connect says the token is not valid                                  | The token lacks `api` or `write_repository`, has expired, is revoked, or is the wrong kind for the method (a personal token under Bot account, or a bot token under Personal access token). Create a new token.                     |
| Connect says the token is not valid on an older self-managed GitLab  | GitLab answers 404 to `GET /personal_access_tokens/self` (older versions lack it) and Agent Desk reports that as an invalid token. Upgrade GitLab.                                                                                  |
| A run fails to start on a group token                                | A group access token is refused for run pods. Connect with a project access token or a service account token (a [personal token](#personal-tokens-and-runs) also works).                                                            |
| The connection later asks to reconnect                               | GitLab answered 401 or 403 (token expired or revoked, or missing scope or role). Create a new token and reconnect.                                                                                                                  |
| Repository or board list is empty                                    | The token reaches no project (for repositories, with at least Developer).                                                                                                                                                           |
| Webhook missing in GitLab > Settings > Webhooks                      | Agent Desk does not create it. Add it by hand with the values from **Configure webhook** (needs Maintainer or Owner in GitLab).                                                                                                     |
| **Generate signing token** is not in GitLab                          | GitLab is older than 19.1. Upgrade, or use **Polling**.                                                                                                                                                                             |
| The dialog says the token is not a GitLab signing token              | The pasted value does not start with `whsec_`. Generate the signing token in GitLab and paste that, not the access token.                                                                                                           |
| A comment in GitLab does nothing                                     | Only new comments on issues and merge requests count, and the author must be a project member with at least Developer. The author must also be mapped (section 5). A delivery with a wrong signature or a stale timestamp gets 401. |
| The provider-users list says GitLab no longer accepts the connection | The token was refused. Reconnect with a new token.                                                                                                                                                                                  |

## Sources

- Project webhooks, signing token, Maintainer role: https://docs.gitlab.com/user/project/integrations/webhooks/
- Personal, project and group access tokens: https://docs.gitlab.com/user/profile/personal_access_tokens/
- Webhook events: https://docs.gitlab.com/user/project/integrations/webhook_events/
- Webhook security: https://docs.gitlab.com/security/webhooks/
