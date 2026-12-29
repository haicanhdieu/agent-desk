## Before you start

This connects a project to GitHub with your own personal access token. Agent Desk acts as you: comments and pull requests show your login, and runs can do what your account can do on the chosen repositories. For a bot name instead, use the **GitHub App** choice.

## Who can do it

- In Agent Desk: a project Owner or Admin.
- At GitHub: you, for your own token. An organization may require an owner's approval before the token can reach its repositories. Adding a webhook needs admin rights on the repository.

## Create the token

A fine-grained token is recommended because it is limited to the repositories you pick.

### Fine-grained token

1. Open [New fine-grained token](https://github.com/settings/personal-access-tokens/new).
2. Enter a **Token name** and choose an **Expiration**.
3. Choose the **Resource owner**: your account or the organization that owns the repositories.
4. Under **Repository access**, choose **Only select repositories** and pick them.
5. Under **Permissions**, **Repository permissions**, set:

| Permission    | Access         | Why                                         |
| ------------- | -------------- | ------------------------------------------- |
| Contents      | Read and write | Clone the repository and push branches      |
| Issues        | Read and write | Read tickets and comments, and post replies |
| Pull requests | Read and write | Open pull requests and comment on them      |
| Metadata      | Read-only      | Added by GitHub                             |

6. Select **Generate token** and copy it.

### Classic token

Use this only if a fine-grained token cannot reach the repositories. Open [Tokens (classic)](https://github.com/settings/tokens), generate a new classic token, tick `repo`, and copy it. The `repo` scope gives access to every repository your account can reach.

## Enter it in Agent Desk

- **Personal access token**: the value shown after **Generate token** on the pages above. GitHub shows it only once. If you lost it, generate a new one.

| Agent Desk field      | Required | Secret |
| --------------------- | -------- | ------ |
| Personal access token | Yes      | Yes    |

In the project, open **Connections**, choose **Add connector**, choose GitHub, then **Personal access token**, paste it and connect.

## Organization approval and limits

- If the organization requires approval, the token stays pending until an organization owner approves it, and it cannot reach the organization's private repositories until then.
- Fine-grained tokens cannot work across several organizations at once, do not suit outside collaborators, and do not cover every GitHub feature. If the token cannot see a repository, use a classic token or the **GitHub App** choice.

## Polling or webhook

Polling works with no extra setup: comments are noticed at the next check. For instant delivery, add a webhook in the repository's settings. You need admin rights on the repository, and one webhook for each repository.

1. In Agent Desk, on **Connections**, open the menu of the connection and choose **Configure webhook**. Select **Generate**, copy the secret and the **Webhook URL**, and save.
2. In GitHub, open the repository's **Settings**, **Webhooks**, **Add webhook**.
3. Paste the URL into **Payload URL**, set **Content type** to `application/json`, and paste the secret into **Secret**. Keep SSL verification on.
4. Choose **Let me select individual events**, tick **Issue comments** only, keep **Active** ticked, and select **Add webhook**.
5. On **Sources**, edit the Repository or Board and choose **Webhook** as its trigger mode.

## Check that it works

The connection is listed on **Connections**. On **Sources**, choose it and pick a repository. Then comment one of the project's commands, for example `/code-review`, on an issue or pull request. A run starts.

## Map people

Open **Provider users** from the connection's menu and map each GitHub user to an Agent Desk member, yourself included. A comment from an unmapped person starts no run. Only repository owners, organization members and collaborators can start runs. If the list of people does not load, search by GitHub login.

## Expiry, replacing and disconnecting

- A token stops working at its expiry date. Create a new one and choose **Reconnect** in the connection's menu.
- To disconnect, choose **Disconnect** in the connection's menu. It is refused while runs of the project are in progress. Then delete the token at GitHub, and any webhook you added.

## Common errors

| Problem                                     | Fix                                                                               |
| ------------------------------------------- | --------------------------------------------------------------------------------- |
| The token is refused                        | It is expired or copied only in part. Create a new one                            |
| A push or a comment fails                   | Set Contents, Issues and Pull requests to **Read and write**                      |
| An organization repository is missing       | Ask an organization owner to approve the token, and check the **Resource owner**  |
| A repository is missing from the list       | Add it under **Repository access** of the token                                   |
| The webhook page is not available on GitHub | You need admin rights on the repository; ask someone who has them, or use Polling |

## Official docs

- [Managing your personal access tokens](https://docs.github.com/en/authentication/keeping-your-account-and-data-secure/managing-your-personal-access-tokens), checked 2026-12-29
- [Managing requests for personal access tokens in your organization](https://docs.github.com/en/organizations/managing-programmatic-access-to-your-organization/managing-requests-for-personal-access-tokens-in-your-organization), checked 2026-12-29
- [Creating webhooks](https://docs.github.com/en/webhooks/using-webhooks/creating-webhooks), checked 2026-12-29
