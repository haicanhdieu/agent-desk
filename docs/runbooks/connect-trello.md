# Connect Trello to a deployed Agent Desk

Set up Trello as a **board** for an Agent Desk that people reach over the internet. You create a Trello Power-Up (this gives an API key and a secret), prepare a test board, connect Trello in Agent Desk with your own key, token and secret, create the board's webhook from Agent Desk, and check that a comment on a Trello card starts a run.

The step-by-step guide for project admins is [Connect Trello](../../plugins/trello-tracker/docs/user-guides/connect-trello.md).

## No deployment key

There is no server setting for Trello. The operator sets nothing: each project admin connects Trello with their own **API key**, **API token** and **API secret** in the Trello connect pane, and those values are stored per connection in the SecretStore ([ADR-0105](../adr/0105-provider-plugins-and-connections.md)). The old `TRELLO_API_KEY` and `TRELLO_API_SECRET` settings no longer exist.

| What a person wants to do            | Needs                                                                                                                                                        |
| ------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Connect Trello and list boards       | Their own API key, token and secret (section 2).                                                                                                             |
| Get new card comments by **Polling** | Nothing more.                                                                                                                                                |
| Get new card comments by **Webhook** | Create the webhook with **Configure webhook** (section 6.2). Deliveries are signed with the connection's own secret. The server must be reachable by Trello. |
| **Start a run** from a card comment  | The commenter must be mapped to an Agent Desk user by an admin (section 6.3). An unmapped commenter's comment is ignored (`ignored_owner_unlinked`).         |

**Recommendation: connect with a dedicated Trello bot account.** Agent Desk posts replies as the token's owner, and the webhook is created and removed with that token. A personal token ties both to one person and stops working when they leave. A personal token still takes commands, because a Trello board always has its own connection (Trello is not a code host): link your Trello member to your Agent Desk user and your `/command` and `/reply` comments act as you.

A Trello API key always comes from a Trello app, even a personal one. Trello's own steps say "Create a Power-Up first", then open <https://trello.com/apps/admin>, open it, and use the **Trello Auth** tab [docs: API introduction]. Sections 2.1 and 2.2 show how.

**Applies to:** a deployed Agent Desk (QA or production). For a laptop, see [local-dev.md](local-dev.md); a laptop cannot receive Trello webhooks, so use Polling there.

Trello is a **board only**. It offers no code host, so a project that uses Trello still needs a repository from another tool (for example GitHub). The plugin id is `trello-board`.

In this runbook, `https://<your-agent-desk-host>` is the address people open Agent Desk at. **Worked example (QA):** `https://agent-desk-qa.myairi.app`. Whatever you use must be exactly the value of `PUBLIC_ORIGIN` on the server (`docs/runbooks/platform-setup.md`).

Source tags: **[code]** means the app code (paths in Sources). **[docs]** means the official Trello docs (URLs in Sources).

## 1. What you need first

- A Trello account that can create a Power-Up in a Trello Workspace. [docs: managing apps] says the first visit to the admin page asks you to accept the "Joint Development Agreement".
- The public address of Agent Desk, with `https` and **no trailing slash**. Example: `https://agent-desk-qa.myairi.app`.
- An Agent Desk project where you may connect tools (the permission `connection:create`, [code: `apps/web/src/app/routes/o.$org.p.$project.desk.connections.tsx:72`]).
- The name of the **operator**, the person who sets server settings. You give them the values in section 4.
- A second Trello account for testing (section 3).
- A Trello account to connect with. A comment the plugin flags as the desk's own is treated as a person's on a Trello board, so a personal account works once their Trello member is linked to their user.
- The server must be reachable from the internet if you want webhooks. Trello sends a `HEAD` request to the callback URL first and does not create the webhook unless it gets `200` [docs: webhooks]. Without that, Agent Desk uses Polling (slower, still works).

## 2. Step-by-step at Trello

### 2.1 Create the Power-Up

[docs: managing apps] describes these steps.

1. Open <https://trello.com/apps/admin>.
2. Click **New** (top right).
3. In the first field ("My app will/doesn't use Power-up capabilities"), pick **My app doesn't use Power-up capabilities**. Agent Desk only uses the REST API and an authorize page, so it needs no Power-Up iframe. Trello says such an app "will not need an Iframe Connector URL" and you can still register an API key on its **Trello Auth** tab [docs: managing apps].
4. Fill in **Name** (for example `Agent Desk QA`), **Workspace**, **Email**, **Support Email** and **Author**. The docs do not say which fields are required, so fill all of them.
5. Click **Create**. The **Basic Information** form opens.

You should see: a page for your new app with a left menu. [docs: managing apps] lists Basic Information, Collaborators, Listings, Privacy and Compliance and, for Power-Ups, Capabilities.

If not: if you see no **New** button or the page asks for an agreement, accept the agreement first and reload.

### 2.2 Generate the API key

1. In the left menu of your app, open the **Trello Auth** tab. [docs: API introduction]
2. Click **Generate a new API Key**.

You should see: an API key (a long string of letters and digits) on the **Trello Auth** tab. The key is not a secret; Trello says it "is intended to be publicly accessible" [docs: API introduction].

### 2.3 Allowed origin

The Trello connect pane shows the **allowed origin** of this Agent Desk (scheme and host, with a Copy button). Add that origin to the **Allowed origins** list of your app on the **Trello Auth** tab, so Trello accepts the token request from it [docs: authorization].

### 2.4 Copy the API key and the secret

1. Copy the **API key** from the **Trello Auth** tab.
2. Find the **secret** on the same tab. Trello says: "That's listed in the **Trello Auth** tab on your Power-Up management page" [docs: authorization]. Agent Desk uses it to check that a webhook really came from Trello: Trello signs each delivery with the app secret [docs: webhooks]. The secret is **not** the API token.
3. In the Trello connect pane, once you type the API key, **Create token on Trello** opens Trello's approval page for that key with read and write access and no expiry. Click **Allow** and copy the token Trello shows.

You should see: three values, the key (public), the token (private) and the secret (private).

If not: if you cannot see a secret on that tab, do not continue. Without it, webhooks are rejected and only Polling works (section 7). Ask the Trello app owner to show it to you.

## 3. Prepare test data

Do this in Trello, with its normal board menus (the developer docs do not cover them).

1. **Workspace.** Use a throwaway Trello Workspace, or a Workspace you own. Do not use a Workspace with real work.
2. **Board.** Create a board called `Agent Desk test`. Agent Desk lists only **open** boards of the connected account (`filter: open`) [code: `plugins/trello-tracker/src/board.ts:44-46`], so do not archive it.
3. **Lists.** Create two lists, for example `To do` and `Done`. Agent Desk does not read lists. It reads **comments on cards** only [code: `webhook.ts:62`, `board.ts:56-59`], so lists are only for your own order.
4. **Card.** Add one card, for example `Try Agent Desk`. Note its short number. Agent Desk refers to a card by this number (`idShort`) [code: `board.ts:86`].
5. **Test user.** Use a second Trello account and add it to the board as a member. This is the person who comments. Agent Desk treats every Trello commenter as trusted, but a run only starts for a commenter an admin has **mapped** to an Agent Desk user (section 6.3) and whose Agent Desk role holds `run:create` on the project. The roles **Owner**, **Admin** and **Member** hold it; **Viewer** does not [code: `packages/db/migrations/0026_seed_role_templates.sql:36,69,87`; `packages/core/src/access/run-owner.ts:141`]. Make the test user an Agent Desk Member or higher.
6. **Agent Desk side.** Have an Owner or Admin ready (only those roles hold `connection:create`, `0026_seed_role_templates.sql:20,53`; it is a project permission, so an Admin of just this project is enough), and a rule called `code-review` as in [local-dev.md](local-dev.md) section 4.

You should see: a board with two lists, one card, and two members.

## 4. The values you enter

Enter these yourself in the Trello connect pane (section 6.1). Never paste them into an issue, a pull request, chat or an agent prompt ([security.md](../conventions/security.md)). They are stored per connection in the SecretStore and never shown again.

| Value      | Where to find it                                                                  | Secret?               |
| ---------- | --------------------------------------------------------------------------------- | --------------------- |
| API key    | Trello app admin, your app, **Trello Auth** tab, after **Generate a new API Key** | No (public by design) |
| API token  | **Create token on Trello** in the Trello connect pane                             | **Yes**               |
| API secret | Same **Trello Auth** tab                                                          | **Yes**               |

## 5. What the operator does

1. Add `trello-board` to `PROVIDER_PLUGINS`, keeping what is already there. Example: `PROVIDER_PLUGINS=github-code,github-board,claude-agent,codex-agent,opencode-agent,gemini-cli-agent,github-copilot-cli-agent,trello-board` (`.env.example`, `packages/core/src/config.ts`). An unknown id stops the api at startup.
2. Check `PUBLIC_ORIGIN` equals `https://<your-agent-desk-host>` with no trailing slash. The callback URL and the signed text are built from it by joining strings.
3. Restart the api and the worker.

You should see: **Trello** in the **Add connector** picker on a project's **Connections** page (section 6).

## 6. Verify

### 6.1 Connect

1. Sign in to Agent Desk as a project admin and open the project's **Connections**.
2. Click **Add connector** and choose **Trello** in the picker.
3. The pane shows the allowed origin and three fields, each saying where to find it: **API key**, **API token** and **API secret** (masked). Fill them in with the values from section 4, and click **Connect**. Connecting creates no webhook.
4. If Trello refuses, nothing is saved and the pane names the refused value (the API key, or the API token when the key alone is accepted). When it cannot tell, it says "key or token".

**Unverified:** telling the key from the token relies on a key-only read of public member data (`GET /members/trello?fields=id&key=`) after a 401 on `/members/me`. This probe has not been checked against live Trello; if Trello answers differently the pane shows the generic "key or token" refusal.

You should see: Trello in the connections list with the Trello username, and the status **Working**. A connection with no key of its own shows **Needs reconnect**.

If not: see section 7.

### 6.2 Create the webhook

Agent Desk creates and removes the board's webhook for you ([ADR-0106](../adr/0106-ticket-intake-and-triggers.md)).

1. Pick the board for the project first (**Sources** > **Choose board**). The dialog needs a board.
2. Open the `...` menu of the Trello connection and choose **Configure webhook** (needs `connection:create`).
3. The dialog shows the board, the Webhook URL (`https://<your-agent-desk-host>/webhooks/trello/<orgId>/<connectionId>`) and **Not created**. Click **Create webhook**. Trello sends a `HEAD` request to the callback URL first and must get a `200`.
4. The webhook is **Active on Trello**. Creating does not switch the mode: on **Sources**, select **Edit** on the Board block, choose **Webhook** and **Save board** afterwards. **Remove from Trello** asks for confirmation, deletes it and sets a board on Webhook to Polling.

A webhook left on an old board (after the board was changed or removed from the project) is listed with its own **Remove**. Changing the board, or reconnecting with a new key or token, sets a board on Webhook to Polling (a board with **No automatic trigger** stays so). Disconnecting removes the webhook; if Trello cannot be reached, delete it in Trello.

Quick end-to-end check: comment on the test card and see how fast the run appears (section 6.4); seconds means a webhook, one polling interval means polling.

### 6.3 Map the test user

1. Sign in to Agent Desk as a project admin and open the project's **Connections** page.
2. In the menu of the Trello connection choose **Provider users** (needs `connection-user-mapping:read`).
3. Select **Add mapping**, choose the Trello member (the list shows members of the boards the token reaches; or **Enter a login or id**), choose the Agent Desk user, and select **Save**.

You should see: the Trello member and the Agent Desk user as a row in the list. A comment from an unmapped member starts no run.

### 6.4 Pick the board and trigger a run

1. As an admin, create a project (or open the setup flow). In **Board**, choose the Trello connection, then `Agent Desk test` [code: `Setup1.tsx:847-862`]. The list shows board names only (`board.ts:48`).
2. Under **How Agent Desk hears about new comments on the board** (`Setup1.tsx:868`), choose **Webhook** (enabled once 6.2 is done), or **Polling** with a **Check every** interval [code: `connection.ts:35-43`]. Trello supports both (`manifest.ts:30`). Polling reads comments added since the last check [code: `board.ts:51-100`].
3. As the test user, add a comment on the test card: `/code-review please`.

You should see: a run in the project's run list. With Webhook the run starts within seconds. With Polling it starts within one interval ("A new command starts a run within ..." [code: `connection.ts:55`]). Only a **new comment** starts anything; edits and other card events are ignored (`webhook.ts:62`).

Agent Desk can also reply on the card. The reply is a card comment posted with the connection's token (`board.ts:114-119`).

If not: section 7.

## 7. Troubleshooting

| Symptom                                               | Cause                                                                                                                                                                                             | Fix                                                                                            |
| ----------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------- |
| No **Trello** in the **Add connector** picker         | `trello-board` is not in `PROVIDER_PLUGINS`, or the api was not restarted                                                                                                                         | Operator fixes it (section 5)                                                                  |
| Connect says the API key or the API token was refused | Trello refused that value                                                                                                                                                                         | Re-copy the named value; a token equal to the secret is refused as the token                   |
| Status **Needs reconnect**                            | Trello answered 401 or 403 (token revoked or wrong), or the connection has no key of its own                                                                                                      | Click **Reconnect** and enter all three values again                                           |
| Comments only arrive after a delay                    | No webhook for that board: the board side is on Polling, the webhook was not created (6.2), or Trello could not reach the callback (it needs a `200` answer to `HEAD`) [docs: webhooks]           | Create the webhook as in 6.2 and check the callback URL is reachable                           |
| Webhook arrives but the api answers 401               | The signature does not match. The secret stored for the connection is not the secret of the app that owns the key; Agent Desk rebuilds the URL from `PUBLIC_ORIGIN`. Trello cannot check a secret | **Reconnect** with the correct secret, and check `PUBLIC_ORIGIN` matches the webhook's address |
| Create webhook says the secret is not set             | The connection has a key and token but no secret                                                                                                                                                  | **Reconnect** and enter the secret                                                             |
| Create webhook says Trello cannot reach the server    | Trello's `HEAD` request to the callback failed                                                                                                                                                    | Make `<PUBLIC_ORIGIN>/webhooks/trello/...` reachable from the internet                         |
| Comment posted but no run                             | The commenter is not mapped (section 6.3), or no rule matches the comment text                                                                                                                    | Map the commenter (6.3). Check the rule name matches the command                               |
| "Rate limit exceeded" / connection shows a retry time | Trello limits: 300 requests per 10 seconds per key, 100 per 10 seconds per token [docs: rate limits]. Agent Desk waits for `Retry-After`, else 60 seconds                                         | Wait. Fewer boards or a longer polling interval helps                                          |
| A board is missing in the board list                  | Only open boards the token can see are listed                                                                                                                                                     | Reopen the board, or add the account as a member                                               |

## Sources

Official docs (fetched 2026-12-07):

- API key and token: <https://developer.atlassian.com/cloud/trello/guides/rest-api/api-introduction/> ("API introduction")
- Authorizing: <https://developer.atlassian.com/cloud/trello/guides/rest-api/authorization/> ("authorization")
- Webhooks and signature: <https://developer.atlassian.com/cloud/trello/guides/rest-api/webhooks/> ("webhooks")
- Rate limits: <https://developer.atlassian.com/cloud/trello/guides/rest-api/rate-limits/> ("rate limits")
- Power-Up admin portal: <https://developer.atlassian.com/cloud/trello/guides/power-ups/managing-apps/> ("managing apps")

Code and decisions in this repo:

- `plugins/trello-tracker/src/`: manifest (connect fields and texts), `connect.ts` (refused value), `webhook.ts` (signature, list, create, remove).
- `packages/core/src/config.ts`: `PUBLIC_ORIGIN`, `PROVIDER_PLUGINS`.
- [ADR-0105](../adr/0105-provider-plugins-and-connections.md) (credentials), [ADR-0106](../adr/0106-ticket-intake-and-triggers.md) (webhooks).
