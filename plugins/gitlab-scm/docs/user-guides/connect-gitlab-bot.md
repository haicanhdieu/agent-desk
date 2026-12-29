## Before you start

Agent Desk acts as a bot: comments and merge requests show the bot's name, not yours. To act as yourself instead, choose **Personal access token**.

## Who can do it

- In Agent Desk: a project Owner or Admin.
- At GitLab: whoever can create the token type you choose, listed below. Adding a webhook needs the Maintainer or Owner role on the GitLab project.

## Choose a token type

| Token type            | Reaches                                   | Who can create it                                                                         | gitlab.com plan                     |
| --------------------- | ----------------------------------------- | ----------------------------------------------------------------------------------------- | ----------------------------------- |
| Service account token | The projects and groups the account is in | Owner of the top-level group (self-managed: an administrator, or a permitted group Owner) | Free, Premium or Ultimate           |
| Project access token  | One project                               | Maintainer or Owner of the project                                                        | Premium or Ultimate                 |
| Group access token    | A group and its projects                  | Owner of the group                                                                        | Premium or Ultimate, not in a trial |

On a self-managed GitLab, project and group access tokens work with any license. Older GitLab versions offer service accounts only with Premium or Ultimate. A Free plan limits how many service accounts a group can have.

A group access token connects, but **runs cannot use it**. Choose a service account or a project access token for a connection that starts runs.

Every token needs these scopes, and no more:

| Scope              | Why                                                       |
| ------------------ | --------------------------------------------------------- |
| `api`              | Read and write issues, merge requests, comments and files |
| `write_repository` | Clone the repository and push branches over HTTPS         |

## Create the token

Do the steps of one token type only.

### Service account token

1. In your top-level group, open **Settings**, **Service accounts**, and choose **Add service account**.
2. Add the service account to the projects or group it should work on, with the **Developer** role.
3. On **Service accounts**, open the menu of the account, choose **Manage access tokens**, then **Generate token** (older versions: **Add new token**). If a token type is asked, choose **Legacy token**.
4. Enter a name and an expiry date, tick `api` and `write_repository`, and create the token.

### Project access token

1. In the project, open **Settings**, **Access tokens**, and choose **Add new token**.
2. Enter a name and an expiry date, set the role to **Developer**, and tick `api` and `write_repository`.
3. Choose **Create project access token**.

### Group access token

1. In the group, open **Settings**, **Access tokens**, and choose **Add new token**.
2. Enter a name and an expiry date, set the role to **Developer**, and tick `api` and `write_repository`.
3. Choose **Create group access token**.

## Enter it in Agent Desk

- **Access token**: the token value shown right after you create the token on the pages above. GitLab shows it only once, when you create it. If you no longer have it, create a new one.

| Agent Desk field | Where to find it                                | Required                  | Secret |
| ---------------- | ----------------------------------------------- | ------------------------- | ------ |
| Access token     | Shown once when the token is created            | Yes                       | Yes    |
| Signing token    | GitLab webhook page, **Generate signing token** | Only if you use a webhook | Yes    |

In the project, open **Connections**, choose **Add connector**, pick GitLab and **Bot account**, paste the token and connect.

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

The connection appears on **Connections** with the token type, its scopes and its expiry. On **Sources**, choose it and pick a repository. Then, as a mapped user, comment one of the project's commands, for example `/code-review`, on an issue or merge request. A run starts.

## Map people

Open **Provider users** from the connection's menu and map each GitLab user to an Agent Desk member. A comment from an unmapped person starts no run. Only project members with the Developer role or higher can start runs. Bots and project access token users cannot be mapped.

## Expiry, replacing and disconnecting

- A token stops working at midnight UTC on its expiry date. GitLab sets an expiry of at most 365 days by default.
- To replace it, create a new token the same way and choose **Reconnect** in the connection's menu. A token of the same identity keeps the connection, its user mappings and its webhook setup.
- To disconnect, choose **Disconnect** in the connection's menu. It is refused while runs of the project are in progress. Then revoke the token in GitLab and delete any webhook you added.

## Common errors

| Problem                                  | Fix                                                                                        |
| ---------------------------------------- | ------------------------------------------------------------------------------------------ |
| The token is refused: scope missing      | Create a token with both `api` and `write_repository`                                      |
| The token is refused: expired or revoked | Create a new token and reconnect                                                           |
| The token is refused: wrong token type   | A token of your own user goes in **Personal access token**, not here                       |
| A run fails to start                     | A group access token cannot be used by runs; use a service account or project access token |
| A repository is missing from the list    | Give the bot at least the Developer role on that project                                   |
| A comment does nothing                   | Map the author, and check that they have the Developer role or higher                      |
| The signing token is refused             | Paste the value that starts with `whsec_`, not the access token                            |

## Official docs

- [Service accounts](https://docs.gitlab.com/user/profile/service_accounts/), checked 2026-12-29
- [Project access tokens](https://docs.gitlab.com/user/project/settings/project_access_tokens/), checked 2026-12-29
- [Group access tokens](https://docs.gitlab.com/user/group/settings/group_access_tokens/), checked 2026-12-29
- [Webhooks](https://docs.gitlab.com/user/project/integrations/webhooks/), checked 2026-12-29
