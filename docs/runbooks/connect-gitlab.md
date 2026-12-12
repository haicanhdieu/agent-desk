# Connect GitLab to a deployed Agent Desk

Set up GitLab so people can connect repositories and boards (issues) from GitLab and start runs from GitLab comments, in a deployed Agent Desk. GitLab is connected with a pasted access token. There is no OAuth application and no `GITLAB_CLIENT_*` setting ([ADR-0105](../adr/0105-provider-plugins-and-connections.md)).

**Applies to:** a deployed Agent Desk reachable on a public `https://` address. Write that address as `https://<your-agent-desk-host>`. For a laptop and the fake provider, see [local-dev.md](local-dev.md) instead.

## What you need

| What a person wants to do                                      | What it needs                                                                                                                                  |
| -------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------- |
| Connect GitLab, list repositories and boards, create a project | A pasted access token (section 3)                                                                                                              |
| Receive comments by webhook or by polling                      | The token, plus a hook you create in GitLab (see [Webhooks and polling](#webhooks-and-polling))                                                |
| **Start a run from a comment**                                 | The commenter's GitLab account mapped to an Agent Desk user by an admin (section 5). An unmapped comment is ignored (`ignored_owner_unlinked`) |

Comments, branches and merge requests are made with the pasted token, so GitLab shows the token's own user: the bot user of a project or group access token, or the owner of a personal access token. Agent Desk takes comments from that user id as its own, so with a personal token every comment its owner writes counts as the desk's own; use a dedicated bot account. Commits are authored by the run owner (their mapped GitLab account on this connection, else their Agent Desk name and email, else the bot).

## 1. What you need first

- [ ] The public address of Agent Desk, with `https://` and no trailing slash, equal to the operator's `PUBLIC_ORIGIN`.
- [ ] For a self-hosted GitLab: its address, which **must start with `https://`**. The plugin refuses any other scheme, and an address with a query, a `#` part, or a user name or password in it. A path prefix is allowed. The host must resolve to a public address: the plugin's guarded requests refuse localhost, private, loopback and link-local addresses, so a GitLab on a private network cannot be connected (there is no allow-list). Leave `GITLAB_BASE_URL` empty for gitlab.com.
- [ ] A dedicated GitLab bot account to create the token with: the connected account must be a dedicated bot account, not a person: the plugin treats every comment written by the connected account as the desk's own, so a person's own `/command` and `/reply` comments from that account are ignored.

## 2. What the operator does

1. Set `GITLAB_BASE_URL` (self-hosted only; empty means `https://gitlab.com`) on **both the api and the worker**. There are no other GitLab variables.
2. Add the GitLab plugin ids to `PROVIDER_PLUGINS`, a comma-separated list. Use `gitlab-code` for repositories and `gitlab-board` for issues. Keep the ids already there. Example:

   ```sh
   PROVIDER_PLUGINS=github-code,github-board,gitlab-code,gitlab-board
   ```

3. Check `PUBLIC_ORIGIN` equals the address you use in the browser.
4. Restart the api and the worker. Each builds its provider list once, when it starts.

## 3. Create the token

- **Scope:** tick **`api`**. Agent Desk reads and writes issues and merge requests, and commits files over the REST API (`plugins/gitlab/src/board.ts:158`, `code.ts:316-319`, `skills.ts:188-222`, `connect.ts:126`). For Git over HTTP, GitLab says: "The `api` scope also grants these permissions" ([personal access tokens](https://docs.gitlab.com/user/profile/personal_access_tokens/)).
- **Role:** choose **Maintainer**. Agent Desk creates no webhook; you do, and GitLab says creating a project webhook needs the Maintainer or Owner role ([Webhooks](https://docs.gitlab.com/user/project/integrations/webhooks/)). Without that role you cannot add the hook, so use polling.
- **Project token:** in the project, **Settings** > **Access tokens** > **Add new token**, then **Create project access token** ([project access tokens](https://docs.gitlab.com/user/project/settings/project_access_tokens/)).
- **Group token (not for runs):** a group access token reaches every repository in the group, so a run is refused one (its bot user is `group_<id>_bot`); use a project or personal token for a connection that starts runs. In the group, **Settings** > **Access tokens** > **Add new token**, then **Create group access token** ([group access tokens](https://docs.gitlab.com/user/group/settings/group_access_tokens/)).
- **Plan:** on gitlab.com, project and group access tokens need a Premium or Ultimate subscription. On a self-managed GitLab any license works (same two pages).

## 4. Connect and check

You need an Agent Desk account that may create connections (`connection:create`).

1. Open a project's **Connections** page (`https://<your-agent-desk-host>/o/<your-org-slug>/p/<project-id>/desk/connections`). Under **Available plugins**, find the **GitLab** card and select **Connect**.
2. Choose **Use a project or group access token**, select **Continue**, paste the token in **Access token**, and select **Connect**.

What you should see: a **Connected GitLab.** banner, and a connection named after your GitLab username (a personal token) or the group (a project or group token).

3. Start creating a project. Choose GitLab as the repository source and pick the connection: the list shows your GitLab projects where you have at least the Developer role. Choose GitLab as the board: the list shows your GitLab projects where you are a member.

## 5. Map provider users

A comment starts a run only when its author is mapped to an Agent Desk user.

1. On the project's **Connections** page, open the menu of the GitLab connection and choose **Provider users**. You need `connection-user-mapping:read`; adding and removing needs `:create` and `:delete`.
2. Select **Add mapping**, choose the GitLab user (search the list, or **Enter a login or id**), choose the Agent Desk user, and select **Save**.
3. Bots, project access token users and deleted accounts cannot be mapped.

## 6. Verify a run starts

1. Polling check: in project setup choose **Polling** with the shortest interval. As a mapped GitLab user, post a comment that starts a run on an issue or merge request of a throwaway GitLab project. The run starts on the next poll.
2. Webhook check: complete **Configure webhook** (see below), then post a comment as a mapped user: the run starts at once. With an unmapped user nothing starts.

## Webhooks and polling

- **You create the webhook by hand.** Agent Desk creates and checks no hook at GitLab ([ADR-0106](../adr/0106-ticket-intake-and-triggers.md)). On **Connections**, open the `...` menu of the GitLab connection, choose **Configure webhook** (needs `connection:create`), and copy the values into GitLab, in the project's **Settings** > **Webhooks**.
- **The URL** is the **Webhook URL** the dialog shows: `https://<your-agent-desk-host>/webhooks/gitlab/<org id>/<connection id>`.
- **The secret** is typed or generated in the dialog (16 to 256 characters), saved, and pasted into GitLab as the **Secret token**, which GitLab returns in the `X-Gitlab-Token` header. GitLab's docs say "The `X-Gitlab-Token` HTTP header is still sent if a secret token is configured" ([Webhooks](https://docs.gitlab.com/user/project/integrations/webhooks/)). Agent Desk compares it in constant time. Saving a new secret replaces the old one: update GitLab too. A request with no or a wrong token gets 401.
- **Ready:** the connection counts as webhook-ready once the dialog is saved. Until then **Webhook** is disabled on the Repository and Board sections (hover the (i) for the steps) and **Polling** is available.
- **Which events** to tick in GitLab: only comments (`note_events: true`) on issues and merge requests, with SSL verification on (`connect.ts:127`). GitLab sends comment events with `X-Gitlab-Event: Note Hook` ([webhook events](https://docs.gitlab.com/user/project/integrations/webhook_events/)), which the plugin accepts (`webhook.ts:54`). System notes, edited comments and all other events are ignored (`webhook.ts:54-79`). The author must be a project member with at least the Developer role to count as trusted (`webhook.ts:7-13`).
- **Reach:** GitLab must be able to reach `https://<your-agent-desk-host>`. On a self-managed GitLab, requests to local network addresses are blocked by default. If Agent Desk is on one, an administrator must go to **Admin** > **Settings** > **Network**, expand **Outbound requests**, and select **Allow requests to the local network from webhooks and integrations** ([webhook security](https://docs.gitlab.com/security/webhooks/)). If the hook still cannot reach Agent Desk, use **Polling**.

## Troubleshooting

| Symptom                                                              | Cause and fix                                                                                                                                                                                                         |
| -------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| No GitLab card on Connections                                        | `PROVIDER_PLUGINS` has neither `gitlab-code` nor `gitlab-board`, or the api was not restarted. Add the ids and restart.                                                                                               |
| Api will not start, error about unknown plugins                      | A typo in `PROVIDER_PLUGINS`. Valid ids are `gitlab-code` and `gitlab-board`.                                                                                                                                         |
| The whole GitLab plugin is unavailable                               | `GITLAB_BASE_URL` is not a valid `https://` address (http, a query, a `#`, or credentials in it). Fix the value.                                                                                                      |
| A run fails to start on a group token                                | A group access token is refused for run pods. Connect with a project access token or a personal access token.                                                                                                         |
| The connection later asks to reconnect                               | GitLab answered 401 or 403 (token expired or revoked, or missing scope or role). Create a new token and reconnect.                                                                                                    |
| Repository or board list is empty                                    | The token reaches no project (for repositories, with at least Developer).                                                                                                                                             |
| Webhook missing in GitLab > Settings > Webhooks                      | Agent Desk does not create it. Add it by hand with the values from **Configure webhook** (needs Maintainer or Owner in GitLab).                                                                                       |
| A comment in GitLab does nothing                                     | Only new comments on issues and merge requests count, and the author must be a project member with at least Developer. The author must also be mapped (section 5). A delivery with a wrong `X-Gitlab-Token` gets 401. |
| The provider-users list says GitLab no longer accepts the connection | The token was refused. Reconnect with a new token.                                                                                                                                                                    |

## Sources

- Project webhooks, Secret token, X-Gitlab-Token, Maintainer role: https://docs.gitlab.com/user/project/integrations/webhooks/
- Personal, project and group access tokens: https://docs.gitlab.com/user/profile/personal_access_tokens/
- Webhook events: https://docs.gitlab.com/user/project/integrations/webhook_events/
- Webhook security: https://docs.gitlab.com/security/webhooks/
