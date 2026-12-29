## Before you start

Agent Desk acts as you: comments and merge requests show your name, and runs can do what your account can do on the chosen projects. For a bot name instead, choose **Bot account**.

Comments you write with the connected account count as Agent Desk's own on merge requests, and also on issues when the same connection serves the Repository and the Board. Such a comment starts no run. If you want to start runs with your own comments there, use **Bot account**.

## Who can do it

- In Agent Desk: a project Owner or Admin.
- At GitLab: you, for your own token. Personal access tokens are available on the Free, Premium and Ultimate plans. An administrator or group Owner may restrict them. Adding a webhook needs the Maintainer or Owner role on the GitLab project.

## Create your token

1. Open [Personal access tokens](https://gitlab.com/-/user_settings/personal_access_tokens): your avatar, **Edit profile**, **Access**, **Personal access tokens**.
2. Choose **Generate token**, then **Legacy token** (older versions: **Add new token**).
3. Enter a token name and an expiry date.
4. Tick these scopes, and no more:

| Scope              | Why                                                       |
| ------------------ | --------------------------------------------------------- |
| `api`              | Read and write issues, merge requests, comments and files |
| `write_repository` | Clone the repository and push branches over HTTPS         |

5. Generate the token and copy it.

## Enter it in Agent Desk

- **Personal access token**: the token value shown right after you generate it on the page above. GitLab shows it only once, when you create it. If you no longer have it, create a new one.

| Agent Desk field      | Where to find it                                | Required                  | Secret |
| --------------------- | ----------------------------------------------- | ------------------------- | ------ |
| Personal access token | Shown once when the token is created            | Yes                       | Yes    |
| Signing token         | GitLab webhook page, **Generate signing token** | Only if you use a webhook | Yes    |

In the project, open **Connections**, choose **Add connector**, pick GitLab and **Personal access token**, paste the token and connect.

## Polling or webhook

Polling works with no extra setup: new comments are noticed at the next check. A webhook delivers them at once and needs GitLab 19.1 or later, so on an older GitLab use polling. Adding a webhook needs the Maintainer or Owner role on the GitLab project.

1. In Agent Desk, on **Connections**, open the menu of the GitLab connection and choose **Configure webhook**. Copy the **Webhook URL**.
2. In GitLab, open your project's **Settings**, **Webhooks**, choose **Add new webhook** and paste the Webhook URL into **URL**.
3. Choose **Generate signing token** and copy it.
4. Under **Trigger**, tick **Comments** and **Confidential comments**.
5. Under **SSL verification**, tick **Enable SSL verification**.
6. Save the webhook in GitLab.
7. Back in Agent Desk, paste the token into the webhook dialog and select **Save**:

- **Signing token**: the value from **Generate signing token** on the webhook page. It starts with `whsec_`. Do not paste the access token here. GitLab shows it only once; if you lost it, generate a new one on the webhook, save the webhook and paste the new one.

8. On **Sources**, edit the Repository or Board and choose **Webhook** as its trigger mode.

**Warning:** with **Confidential comments** ticked, a command written in an internal note gets a reply that is visible to everyone who can see the issue or merge request, and the reply can include run output. Polling reads internal notes too.

GitLab must be able to reach your Agent Desk address. If it cannot, use polling.

## Self-hosted GitLab

A self-hosted GitLab works when its address starts with `https://` and is publicly reachable; a GitLab on a private network cannot be connected. Your administrator sets this up, see the [GitLab setup runbook](https://github.com/haicanhdieu/agent-desk/blob/main/docs/runbooks/connect-gitlab.md). On your own GitLab, open the same pages on your own host instead of gitlab.com.

## Check that it works

The connection appears on **Connections** under your username, with the token's scopes and expiry. On **Sources**, choose it and pick a repository. Then ask another mapped project member to comment one of the project's commands, for example `/code-review`, on an issue or merge request. A run starts.

## Map people

Open **Provider users** from the connection's menu and map each GitLab user to an Agent Desk member, yourself included. A comment from an unmapped person starts no run. Only project members with Developer access or higher can start runs.

## Expiry, replacing and disconnecting

- A token stops working at midnight UTC on its expiry date. GitLab sets an expiry of at most 365 days by default.
- To replace it, create a new token the same way and choose **Reconnect** in the connection's menu. A token of the same identity keeps the connection, its user mappings and its webhook setup.
- To disconnect, choose **Disconnect** in the connection's menu. It is refused while runs of the project are in progress. Then revoke the token in GitLab and delete any webhook you added.

## Common errors

| Problem                                  | Fix                                                                   |
| ---------------------------------------- | --------------------------------------------------------------------- |
| The token is refused: scope missing      | Create a token with both `api` and `write_repository`                 |
| The token is refused: expired or revoked | Create a new token and reconnect                                      |
| The token is refused: wrong token type   | A token of a bot or service account goes in **Bot account**, not here |
| A repository is missing from the list    | You need Developer access or higher on that project                   |
| Your own comment does nothing            | See the note about your own comments in **Before you start**          |
| The signing token is refused             | Paste the value that starts with `whsec_`, not the access token       |

## Official docs

- [Personal access tokens](https://docs.gitlab.com/user/profile/personal_access_tokens/), checked 2026-12-29
- [Webhooks](https://docs.gitlab.com/user/project/integrations/webhooks/), checked 2026-12-29
