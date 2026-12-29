## Before you start

Jira is a board only: it holds the tickets, so the project still needs a repository from a code host. It works with Atlassian Cloud only (an address ending in `.atlassian.net`), not Jira Server or Data Center.

Agent Desk acts as the account that owns the API token: its replies on tickets show that account's name. A dedicated bot account is recommended, so the replies are clearly from Agent Desk and do not stop when a person leaves. A personal account also works.

## Who can do it

- In Agent Desk: a project Owner or Admin.
- At Jira: the token's account creates its own API token, and must be able to browse the project and add comments on its issues. Listing people for mapping needs the **Browse users and groups** permission. A webhook needs the **Administer Jira** permission.

## Create the API token

1. Sign in to Atlassian as the account that will own the token.
2. Open [API tokens](https://id.atlassian.com/manage-profile/security/api-tokens) at id.atlassian.com (**Security**, **API tokens**).
3. Choose **Create API token**, or **Create API token with scopes** for fewer permissions.
4. Enter a name and an expiry date. A token lasts 1 to 365 days.
5. For a scoped token, choose Jira and select these scopes:

| Scope             | Why                      |
| ----------------- | ------------------------ |
| `read:jira-work`  | Read projects and issues |
| `read:jira-user`  | Read people, to map them |
| `write:jira-work` | Add comments to issues   |

6. Create the token and copy it.

## Enter it in Agent Desk

- **Jira site**: open Jira in your browser and copy the start of the address bar, for example `https://your-team.atlassian.net`, with no path or port. If you cannot find it, ask your Jira admin for the address.
- **Account email**: the email of the Atlassian account that owns the token, shown on that account's profile. If you are not sure, sign out and sign in again to see which email you use.
- **API token**: the value from **Create API token** on the page above. Atlassian shows it only once. If you no longer have it, revoke it and create a new one.

| Agent Desk field | Where to find it                  | Required                  | Secret |
| ---------------- | --------------------------------- | ------------------------- | ------ |
| Jira site        | The browser address bar           | Yes                       | No     |
| Account email    | The token owner's profile         | Yes                       | No     |
| API token        | id.atlassian.com, API tokens      | Yes                       | Yes    |
| Secret           | **Generate** in Configure webhook | Only if you use a webhook | Yes    |

In the project, open **Connections**, choose **Add connector**, pick Jira, fill the three fields and connect. Then on **Sources**, choose this connection as the project's **Board** and pick a Jira project.

## Polling or webhook

Polling works with no extra setup: new comments are noticed at the next check. A webhook delivers them at once. Jira must be able to reach your Agent Desk address; if it cannot, use polling. Agent Desk cannot create the webhook for you.

1. In Agent Desk, on **Connections**, open the menu of the Jira connection and choose **Configure webhook**. Copy the **Webhook URL**.
2. Get the webhook secret:

- **Secret**: choose **Generate** in Configure webhook, then **Copy**. You can also type your own. If you lose it, generate a new one and put the same value in Jira and in Agent Desk.

3. In Jira, open **Settings**, **System**, then **WebHooks** (under Advanced), and choose **Create a WebHook**.
4. Paste the Webhook URL into **URL** and the secret into **Secret**.
5. Under the events, tick only **Comment created**.
6. Optionally narrow it with the JQL filter `project = <KEY>`, with your project key instead of `<KEY>`.
7. Save the webhook in Jira, then select **Save** in Agent Desk.
8. On **Sources**, edit the Board and choose **Webhook** as its trigger mode.

## Check that it works

The connection appears on **Connections** under the Jira site. Ask a mapped project member to comment one of the project's commands, for example `/code-review`, on an issue. A run starts, at once with a webhook or at the next check with polling.

## Map people

Open **Provider users** from the connection's menu and map each Atlassian user to an Agent Desk member, yourself included. A comment from an unmapped person starts no run. The member also needs a project role that can start runs. Without **Browse users and groups** the list is empty: enter the Atlassian account id by hand.

## Expiry, replacing and disconnecting

- A token stops working on its expiry date. Note the date and replace the token before it.
- To replace it, create a new token and choose **Reconnect** in the connection's menu. The webhook secret and trigger mode are kept. Then revoke the old token at id.atlassian.com.
- To disconnect, choose **Disconnect** in the connection's menu. It is refused while runs of the project are in progress. Then revoke the token and delete the webhook in Jira: Agent Desk does not remove it.

## Common errors

| Problem                            | Fix                                                                                              |
| ---------------------------------- | ------------------------------------------------------------------------------------------------ |
| The email or token is refused      | Check both. Jira does not say which one is wrong. An expired or revoked token needs a new one    |
| Jira would not let this account in | It lacks permission or is locked by a CAPTCHA. Sign in to Jira once in a browser, then try again |
| The site address is refused        | Use `https://your-team.atlassian.net` with no path or port                                       |
| A project is missing from the list | The token's account cannot browse it. Ask a Jira admin                                           |
| A comment starts no run            | Map the person who commented, and check their project role                                       |
| The list of people is empty        | The token's account lacks **Browse users and groups**                                            |

## Official docs

- [Manage API tokens for your Atlassian account](https://support.atlassian.com/atlassian-account/docs/manage-api-tokens-for-your-atlassian-account/), checked 2026-12-29
- [Jira Cloud webhooks](https://developer.atlassian.com/cloud/jira/platform/webhooks/), checked 2026-12-29
