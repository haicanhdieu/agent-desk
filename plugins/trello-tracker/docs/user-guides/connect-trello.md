## Before you start

Trello is a board only: it holds the cards, so the project still needs a repository from a code host.

Agent Desk acts as the account that creates the token: its replies on cards show that account's name. A dedicated bot account is recommended, so the replies are clearly from Agent Desk and do not stop when a person leaves. A personal account also works.

## Who can do it

- In Agent Desk: a project Owner or Admin.
- At Trello: any account that can create an app in a Workspace and is a member of the boards you want to use.

## Create an app at Trello

1. Sign in to Trello as the account that will own the token.
2. Open [trello.com/apps/admin](https://trello.com/apps/admin) and choose **New**. Accept the developer agreement if Trello asks.
3. Choose that your app **doesn't use Power-up capabilities**.
4. Fill in the name (for example `Agent Desk`), the Workspace and the contact fields, then choose **Create**.
5. Open the app's **Trello Auth** tab and choose **Generate a new API Key**.
6. On the same tab, add `<PUBLIC_ORIGIN>` to **Allowed origins**.

## Enter it in Agent Desk

- **API key**: copy it from the **Trello Auth** tab of your app at trello.com/apps/admin. You can read it there again at any time. If there is none, choose **Generate a new API Key**.
- **API secret**: the **Secret** on the same tab. It is not the token. You can read it there again. If you cannot see it, ask the owner of the app.
- **API token**: in Agent Desk, enter the API key, choose **Create token on Trello**, then **Allow** on Trello, and copy the token Trello shows. It is shown once: if you lose it, choose **Create token on Trello** again. If the button does not appear, check that the API key is filled in.

| Agent Desk field | Where to find it                         | Required | Secret |
| ---------------- | ---------------------------------------- | -------- | ------ |
| API key          | Your app, **Trello Auth** tab            | Yes      | No     |
| API secret       | Your app, **Trello Auth** tab            | Yes      | Yes    |
| API token        | **Create token on Trello** in Agent Desk | Yes      | Yes    |

In the project, open **Connections**, choose **Add connector**, pick Trello, fill the three fields and connect. Then on **Sources**, choose this connection as the project's **Board** and pick a board.

## Permissions

The token has read and write access to everything its account can reach, and it does not expire. Agent Desk needs read access for boards, cards, comments and members, and write access to add comments and to create the webhook. Trello does not offer a narrower choice for this, so limit the boards the account belongs to.

## Polling or webhook

Polling works with no extra setup: new comments are noticed at the next check. A webhook delivers them at once. Agent Desk creates it for you, and Trello must be able to reach your Agent Desk address; if it cannot, use polling.

1. Choose the board first, on **Sources**.
2. On **Connections**, open the menu of the Trello connection and choose **Configure webhook**.
3. Choose **Create webhook**. There is no webhook secret to copy: the **API secret** you entered signs each delivery.
4. On **Sources**, edit the Board and choose **Webhook** as its trigger mode.

## Check that it works

The connection appears on **Connections** under the Trello username. Ask a mapped project member to comment one of the project's commands, for example `/code-review`, on a card of the board. A run starts, at once with a webhook or at the next check with polling.

## Map people

Open **Provider users** from the connection's menu and map each Trello member to an Agent Desk member, yourself included. A comment from an unmapped person starts no run. The member also needs a project role that can start runs.

## Replacing and disconnecting

- The token has no expiry. To replace it, choose **Create token on Trello** again and use **Reconnect** in the connection's menu. This removes the webhook and sets the board to polling, so create the webhook again.
- To revoke a token, open your [Trello account page](https://trello.com/u/my/account), find **Applications** and choose **Revoke**.
- To disconnect, choose **Disconnect** in the connection's menu. It is refused while runs of the project are in progress. Agent Desk removes its webhook; then revoke the token.

## Common errors

| Problem                          | Fix                                                                                        |
| -------------------------------- | ------------------------------------------------------------------------------------------ |
| The token is refused             | You may have pasted the Secret as the token. Create it with **Create token on Trello**     |
| The API key is refused           | Copy the key again from the **Trello Auth** tab                                            |
| A board is missing from the list | It is closed or not shared with the account. Reopen it or add the account to it            |
| The webhook cannot be created    | Trello cannot reach your Agent Desk address (not reachable from the internet). Use polling |
| Trello rejects the token page    | Add `<PUBLIC_ORIGIN>` to **Allowed origins** of your app                                   |
| A comment starts no run          | Map the person who commented, and check their project role                                 |

## Official docs

- [Trello REST API introduction](https://developer.atlassian.com/cloud/trello/guides/rest-api/api-introduction/), checked 2026-12-29
- [Managing apps](https://developer.atlassian.com/cloud/trello/guides/power-ups/managing-apps/), checked 2026-12-29
- [Authorization](https://developer.atlassian.com/cloud/trello/guides/rest-api/authorization/), checked 2026-12-29
- [Revoke a Trello token](https://support.atlassian.com/trello/docs/revoking-a-trello-token/), checked 2026-12-29
- [Webhooks](https://developer.atlassian.com/cloud/trello/guides/rest-api/webhooks/), checked 2026-12-29
