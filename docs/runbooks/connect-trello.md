# Connect Trello to a deployed Agent Desk

Set up Trello as a **board** for an Agent Desk that people reach over the internet. You create a Trello Power-Up (this gives an API key and a secret), prepare a test board, hand the values to the operator, and check that a comment on a Trello card starts a run.

## Do you need the deployment key?

The **deployment key** is the pair `TRELLO_API_KEY` and `TRELLO_API_SECRET` that the operator sets on the server. Both are optional for the server to start: Agent Desk starts and `trello-board` loads without them (`plugins/trello/src/config.ts:5-8,16-22`, `plugins/trello/src/index.ts:15-16`). The dialog still lists both Trello ways; the ones that need the key fail (below).

| What a person wants to do                                         | Needs the deployment key?                                                                                                                                                                                                     | Source                                                                                                        |
| ----------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------- |
| Connect Trello with **Use an API key and token**, and list boards | **No.** The person pastes their own key and token.                                                                                                                                                                            | `connect.ts:13-27`, `board.ts:43-49`                                                                          |
| Get new card comments by **Polling**                              | **No.**                                                                                                                                                                                                                       | `board.ts:51-100`                                                                                             |
| Get new card comments by **Webhook**                              | **Yes**, both parts. Hooks are made only when `TRELLO_API_SECRET` is set and the pasted key equals `TRELLO_API_KEY`.                                                                                                          | `connect.ts:76-80`, `webhook.ts:86-91`                                                                        |
| Connect with **Sign in with Trello**                              | **Yes.** Without the key the api answers 503 "The provider is not available right now. Try again later."                                                                                                                      | `client.ts:93-97,156`, `connect.ts:46-50`, `problem.filter.ts:100-104`                                        |
| **Link a Trello account** in Profile (Link)                       | **Yes.** Without the key the api answers 503 "The provider is not available".                                                                                                                                                 | `identity.ts:7-17`, `linked-accounts.service.ts:155-165`                                                      |
| **Start a run** from a card comment                               | **Yes**, because the commenter must have a linked Trello account and linking needs the key. An unlinked commenter's comment is ignored (`ignored_owner_unlinked`). The only other way to create a link is the dev-only login. | `run-owner.ts:134-140`, `linked-accounts.service.ts:213-217`, `apps/api/src/auth/dev-login.controller.ts:104` |
| Comments from Agent Desk show **as a person**                     | **Yes**, through **Sign in with Trello** (it stores the person's username). A pasted token posts as the Trello account that owns the token and has no person label in Agent Desk.                                             | `connect.ts:29-43`, `connect.ts:18-26`, `board.ts:114-119`                                                    |

**Recommendation: set the deployment key.** Without it people can connect a board and Agent Desk can read it, but no one can start a run from a Trello comment. With the key, everything works and Webhook is available. Skip the key only if you want Trello as a read-only intake that nobody uses to start runs.

A Trello API key always comes from a Trello app, even a personal one. Trello's own steps say "Create a Power-Up first", then open <https://trello.com/apps/admin>, open it, and use the **Trello Auth** tab [docs: API introduction]. So a person who pastes their own key must register an app there too. Sections 2.1 and 2.2 show how.

**Applies to:** a deployed Agent Desk (QA or production). For a laptop, see [local-dev.md](local-dev.md); a laptop cannot receive Trello webhooks, so use Polling there.

Trello is a **board only**. It offers no code host, so a project that uses Trello still needs a repository from another tool (for example GitHub). The plugin id is `trello-board` (`plugins/trello/src/manifest.ts:31`).

In this runbook, `https://<your-agent-desk-host>` is the address people open Agent Desk at. **Worked example (QA):** `https://agent-desk-qa.myairi.app`. Whatever you use must be exactly the value of `PUBLIC_ORIGIN` on the server (`docs/runbooks/platform-setup.md:19`).

Source tags: **[code]** means the app code (paths in Sources). **[docs]** means the official Trello docs (URLs in Sources).

## 1. What you need first

- A Trello account that can create a Power-Up in a Trello Workspace. [docs: managing apps] says the first visit to the admin page asks you to accept the "Joint Development Agreement".
- The public address of Agent Desk, with `https` and **no trailing slash**. Example: `https://agent-desk-qa.myairi.app`.
- An Agent Desk org where you may connect tools (the permission `connection:create`, [code: `apps/web/src/app/routes/o.$org.settings.connections.tsx:43`]).
- The name of the **operator**, the person who sets server settings. You give them the values in section 4.
- A second Trello account for testing (section 3).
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

### 2.3 Add the allowed origin

Agent Desk's "Sign in with Trello" and "Link your account" flows send the person to Trello and ask Trello to send them back to `https://<your-agent-desk-host>/provider-return/connect/trello` or `.../provider-return/link/trello` [code: `connections.service.ts:153-158`, `linked-accounts.service.ts:39-44`]. Trello only redirects to origins you list. With none listed, **no redirect works** [docs: authorization].

1. On the same **Trello Auth** tab, find the allowed origins list. Trello says you manage your key's allowed origins there [docs: authorization, security].
2. Add exactly the origin, no path, no trailing slash:

```text
https://<your-agent-desk-host>
```

QA example:

```text
https://agent-desk-qa.myairi.app
```

3. Save.

You should see: the origin in the list.

If not: a typo here is the most common cause of the "Sign in with Trello" button ending on a Trello error page or going nowhere (section 7). Trello's authorization page says a `*` wildcard such as `https://*.myapplication.com` is allowed [docs: authorization], but list the one exact origin anyway: it works whether or not wildcards are honoured. Check at once: after you finish section 6.1, the Trello page that asks you to **Allow** must open and send you back to Agent Desk. If Trello blocks the redirect, the origin is wrong.

### 2.4 Copy the API key and the secret

1. Copy the **API key** from the **Trello Auth** tab.
2. Find the **secret** on the same **Trello Auth** tab. Trello says: "That's listed in the **Trello Auth** tab on your Power-Up management page" [docs: authorization]. Some older guides call this tab "API Key"; if you do not see **Trello Auth**, open that tab. Agent Desk uses the secret to check that a webhook really came from Trello: Trello signs each delivery with the app secret [docs: webhooks; code: `plugins/trello/src/webhook.ts:21-26`].

You should see: two values, the key (public) and the secret (private).

If not: if you cannot see a secret on that tab, do not continue. Without it, webhooks are rejected and only Polling works (section 7). Ask the Trello app owner to show it to you.

## 3. Prepare test data

Do this in Trello, with its normal board menus (the developer docs do not cover them).

1. **Workspace.** Use a throwaway Trello Workspace, or a Workspace you own. Do not use a Workspace with real work.
2. **Board.** Create a board called `Agent Desk test`. Agent Desk lists only **open** boards of the connected account (`filter: open`) [code: `plugins/trello/src/board.ts:44-46`], so do not archive it.
3. **Lists.** Create two lists, for example `To do` and `Done`. Agent Desk does not read lists. It reads **comments on cards** only [code: `webhook.ts:62`, `board.ts:56-59`], so lists are only for your own order.
4. **Card.** Add one card, for example `Try Agent Desk`. Note its short number. Agent Desk refers to a card by this number (`idShort`) [code: `board.ts:86`].
5. **Test user.** Use a second Trello account and add it to the board as a member. This is the person who comments. Agent Desk treats every Trello commenter as trusted, but a run only starts for a commenter who has **linked their Trello account** in Agent Desk and whose Agent Desk role holds `run:create` on the project. The roles **Owner**, **Admin** and **Member** hold it; **Viewer** does not [code: `packages/db/migrations/0026_seed_role_templates.sql:36,69,87`; `packages/core/src/access/run-owner.ts:141`; spec BR-15, `...multi-provider-projects-design.md:54`]. Make the test user an Agent Desk Member or higher.
6. **Agent Desk side.** Have an org Owner or Admin ready (only those roles hold `connection:create`, `0026_seed_role_templates.sql:20,53`), and a rule called `code-review` as in [local-dev.md](local-dev.md) section 4.

You should see: a board with two lists, one card, and two members.

## 4. The values to hand over

Give these to the operator through the **secrets channel** your team uses for credentials. **Never paste them into an issue, a pull request, chat or an agent prompt** ([security.md](../conventions/security.md)).

| Name                | Where to find it                                                                  | Secret?                                                    |
| ------------------- | --------------------------------------------------------------------------------- | ---------------------------------------------------------- |
| `TRELLO_API_KEY`    | Trello app admin, your app, **Trello Auth** tab, after **Generate a new API Key** | No (public by design, but still hand it over the same way) |
| `TRELLO_API_SECRET` | Same **Trello Auth** tab                                                          | **Yes**                                                    |
| Public address      | The `https://<your-agent-desk-host>` you used in 2.3                              | No                                                         |

Both settings are optional in the code (`plugins/trello/src/config.ts:5-8`, `.env.example:49-52`), but see the table at the top: without `TRELLO_API_KEY` nobody can use **Sign in with Trello** or link a Trello account, so no run starts from a card comment. Without `TRELLO_API_SECRET` no webhook is verified (`webhook.ts:86-91`) or registered (`connect.ts:80`). A project side saves Webhook only when the hook can be registered; otherwise it stays on Polling.

You never hand over an individual Trello **token**. People create those themselves in section 5.

## 5. What the operator does with them

1. Set `TRELLO_API_KEY` and `TRELLO_API_SECRET` as environment settings on **both the api and the worker**. Keep the secret in the secret store, not in the repository.
2. Add `trello-board` to `PROVIDER_PLUGINS`, keeping what is already there. Example: `PROVIDER_PLUGINS=github-code,github-board,trello-board` (`.env.example:55-56`, `packages/core/src/config.ts:140-151`). An unknown id stops the api at startup (`docs/adr/0045-...md:19`).
3. Check `PUBLIC_ORIGIN` equals `https://<your-agent-desk-host>` with no trailing slash. The callback URL and the signed text are built from it by joining strings (`packages/core/src/providers/webhook-registration.ts`, `webhooks.controller.ts:122-125`).
4. Restart the api and the worker.

You should see: **Trello** under **Available tools** on the Connections screen (section 6).

## 6. Verify

### 6.1 Connect

1. Sign in to Agent Desk as an org admin and open **Settings > Connections**.
2. Under **Available tools**, find the **Trello** card and click **Connect** [code: `OrgConnections.tsx:143-156`, `ProviderCard.tsx`].
3. The dialog is titled **Connect Trello** and asks **How should Agent Desk connect?** [code: `ConnectDialog.tsx:95,129`]. Pick one:
   - **Sign in with Trello**: "Agent Desk acts as you after you authorize it on Trello. Comments show your username." (`manifest.ts:25`). Click **Continue**. Trello opens an authorization page for the app named **Agent Desk** that asks for `read,write` access and a token that **never expires** (`client.ts:157-161`, `connect.ts:49`). Click **Allow**. You are sent back to `https://<your-agent-desk-host>/provider-return/connect/trello`. The token arrives in the address after `#`, so only the browser sees it. The page passes it to the api and then clears the address bar [code: `landing.ts:11-37`, `routes.ts:168-176`].
   - **Use an API key and token**: "Agent Desk acts with the key and token you paste, on the boards that token can reach." (`manifest.ts:14`). The form has **API key** and **API token** (secret) fields [code: `manifest.ts:16-19`]. Use the key from 2.4. For the token, open the **Token** link next to the key on the **Trello Auth** tab and click **Allow** [docs: API introduction]. Do not use that link: Trello's docs do not state its scope. Make the token yourself with the scopes Agent Desk needs (it reads boards and posts card comments, `board.ts:44-59,117`). Open this address in your browser, with your own API key in place of `<API key>`:

     ```text
     https://trello.com/1/authorize?key=<API key>&name=Agent%20Desk&response_type=token&scope=read,write&expiration=never
     ```

     These parameters and values (`scope` `read,write`; `expiration` `1hour`, `1day`, `30days` or `never`; the token is shown in the browser when no `return_url` is given) come from [docs: authorization]. Click **Allow** and copy the token Trello shows. A token that expires makes the connection show **Needs reconnect** later, so choose `never` or plan to reconnect. Check at once: the connection shows **Working**, and after 6.4 the reply appears as a comment on the card.

You should see: Trello in the **Connected** list with the Trello username, and the status **Working** [code: `ConnectionRow.tsx:18`, `connect.ts:18-26`].

If not: see section 7.

### 6.2 Check the webhook was made

Only the "Sign in with Trello" way, or the "API key and token" way with the **same API key as `TRELLO_API_KEY`**, gets webhooks. A pasted key from another app is polled instead (`connect.ts:76-80`). Connecting creates no webhook. A hook is added for a board when a project saves Webhook for its board side (no cap on boards), pointing to `https://<your-agent-desk-host>/webhooks/trello/<orgId>/<connectionId>` (`connect.ts:81-96`, `packages/core/src/providers/webhook-registration.ts`).

Open the project's Agent tab > Repository and board: the board side shows "No webhook on Trello" with the reason when no hook was made, and the side can be switched to Polling there. The api log carries a `webhook registration` line with `status` and `reason` (never Trello's own text) (`packages/core/src/providers/webhook-registration.ts`). Quick end-to-end check: comment on the test card and see how fast the run appears (section 6.4); seconds means a webhook, one polling interval means polling.

### 6.3 Link the test user

1. Sign in to Agent Desk as the test user and open **Profile**.
2. Under **Linked accounts**, click **Link** on the Trello row [code: `Profile.tsx:115`, `LinkedAccountGroup.tsx:98`].
3. On Trello, click **Allow**. This asks only for `read` access for **1 hour** (`identity.ts:9`). Agent Desk keeps only the Trello id and username (`identity.ts:4`).

You should see: your Trello username under Linked accounts.

### 6.4 Pick the board and trigger a run

1. As an admin, create a project (or open the setup flow). In **Board**, choose the Trello connection, then `Agent Desk test` [code: `Setup1.tsx:847-862`]. The list shows board names only (`board.ts:48`).
2. Under **How Agent Desk hears about new comments on the board** (`Setup1.tsx:868`), choose **Webhook**, or **Polling** with a **Check every** interval [code: `connection.ts:35-43`]. Trello supports both (`manifest.ts:30`). Polling reads comments added since the last check [code: `board.ts:51-100`].
3. As the test user, add a comment on the test card: `/code-review please`.

You should see: a run in the project's run list. With Webhook the run starts within seconds. With Polling it starts within one interval ("A new command starts a run within ..." [code: `connection.ts:55`]). Only a **new comment** starts anything; edits and other card events are ignored (`webhook.ts:62`).

Agent Desk can also reply on the card. The reply is a card comment posted with the connection's token (`board.ts:114-119`).

If not: section 7.

## 7. Troubleshooting

| Symptom                                                                                              | Cause                                                                                                                                                                                                                                                  | Fix                                                                                                                                                                               |
| ---------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| No **Trello** card under Available tools                                                             | `trello-board` is not in `PROVIDER_PLUGINS`, or the api was not restarted                                                                                                                                                                              | Operator fixes it (section 5)                                                                                                                                                     |
| Connect fails right away                                                                             | `TRELLO_API_KEY` is not set on the api: the plugin raises `unavailable` (`client.ts:93-97`)                                                                                                                                                            | Operator sets the key, restarts                                                                                                                                                   |
| Trello shows an error or blocks the redirect after **Allow**                                         | The origin is not in the allowed origins, or has a typo or trailing slash [docs: authorization: "If no allowed origins are set, no redirect URL will work"]                                                                                            | Fix 2.3. Origin must equal `PUBLIC_ORIGIN`                                                                                                                                        |
| Back in Agent Desk but not connected, or the landing page shows an error                             | The return has no `state` or no `token` (a refusal comes back with an empty `token=` and an `error=`) (`landing.ts:20-26`; [docs: authorization])                                                                                                      | Start again from **Connect** and click **Allow**                                                                                                                                  |
| Status **Needs reconnect**                                                                           | Trello answered 401 or 403: the token was revoked or is wrong (`client.ts:58`). Tokens can be revoked by the user in Trello [docs: authorization]                                                                                                      | Click **Reconnect** and authorize again (`ConnectionRow.tsx:77`)                                                                                                                  |
| Comments only arrive after a delay                                                                   | No webhook for that board: the board side of the project is on Polling, the key is not the deployment key, or no secret is set (`connect.ts:74-99`), or Trello could not reach the callback (it needs a `200` answer to `HEAD`) [docs: webhooks]       | Fix the cause and save the board side as Webhook again. Read the reason on the side's "No webhook" warning, or the api log line `webhook registration` with `status` and `reason` |
| Webhook arrives but the api answers 401                                                              | The signature does not match. Trello signs body plus callback URL with the app secret [docs: webhooks]; Agent Desk rebuilds the URL from `PUBLIC_ORIGIN` (`webhook.ts:86-91`, `webhooks.controller.ts:122-125`)                                        | Check `TRELLO_API_SECRET` is the secret of the same app as `TRELLO_API_KEY`, and `PUBLIC_ORIGIN` matches the address used when the webhook was created                            |
| Comment posted but no run, and the Link button in Profile fails with "The provider is not available" | `TRELLO_API_KEY` is not set on the api, so linking cannot start (`identity.ts:7-17`)                                                                                                                                                                   | Operator sets the deployment key (section 5)                                                                                                                                      |
| Comment posted but no run                                                                            | The commenter has not linked Trello, or no rule matches the comment text                                                                                                                                                                               | Link in **Profile** (6.3). Check the rule name matches the command                                                                                                                |
| "Rate limit exceeded" / connection shows a retry time                                                | Trello limits: 300 requests per 10 seconds per key, 100 per 10 seconds per token, and 100 per 900 seconds on `/1/members/` [docs: rate limits]. Agent Desk maps 429 to `rate_limited` and waits for `Retry-After`, else 60 seconds (`client.ts:59-63`) | Wait. Fewer boards or a longer polling interval helps                                                                                                                             |
| A board is missing in the board list                                                                 | Only open boards the token can see are listed (`board.ts:44-46`)                                                                                                                                                                                       | Reopen the board, or add the account as a member                                                                                                                                  |

## Sources

Official docs (fetched 2026-12-07):

- API key and token: <https://developer.atlassian.com/cloud/trello/guides/rest-api/api-introduction/> ("API introduction")
- Authorizing: <https://developer.atlassian.com/cloud/trello/guides/rest-api/authorization/> ("authorization")
- Webhooks and signature: <https://developer.atlassian.com/cloud/trello/guides/rest-api/webhooks/> ("webhooks")
- Rate limits: <https://developer.atlassian.com/cloud/trello/guides/rest-api/rate-limits/> ("rate limits")
- Power-Up admin portal: <https://developer.atlassian.com/cloud/trello/guides/power-ups/managing-apps/> ("managing apps")
- Power-Up security (allowed origins): <https://developer.atlassian.com/cloud/trello/guides/power-ups/security/> ("security")

Code and specs in this repo:

- `plugins/trello/src/config.ts:5-23`: `TRELLO_API_KEY`, `TRELLO_API_SECRET`, both optional.
- `plugins/trello/src/manifest.ts:10-35`: connect ways, `intake: ['webhook','polling']`, `offers` board and identity only, `returnsInFragment`.
- `plugins/trello/src/client.ts:5-6,58-63,93-97,147-164`: API base, authorize URL and parameters, error mapping.
- `plugins/trello/src/connect.ts:45-100`: scopes `read,write` with `never`, webhook registration rules.
- `plugins/trello/src/identity.ts:7-17`: link flow, `read` and `1hour`.
- `plugins/trello/src/webhook.ts:21-26,84-96`: HMAC-SHA1 signature check on `X-Trello-Webhook`.
- `plugins/trello/src/board.ts:43-119`: board list, polling, comments.
- `packages/core/src/providers/webhook-registration.ts`: webhook URL from `PUBLIC_ORIGIN`; `apps/api/src/connections/connections.service.ts:153-158`: return address.
- `apps/api/src/linked-accounts/linked-accounts.service.ts:39-44`: link return address.
- `apps/api/src/intake/webhooks.controller.ts:62-76,110-135`: `HEAD` answers and signature check.
- `apps/web/src/features/providerReturn/landing.ts:11-37`: token read from the address fragment.
- `packages/contracts/src/routes.ts:168-176`: `POST /api/connections/:provider/callback`.
- `packages/core/src/config.ts:82,140-151`: `PUBLIC_ORIGIN`, `PROVIDER_PLUGINS`.
- `.env.example:49-56`, `docs/runbooks/platform-setup.md:44-59`.
- `docs/superpowers/specs/2026-12-04-multi-provider-projects-design.md:54,355`, `docs/adr/0045-provider-plugin-sdk-and-independent-plugin-packages.md:19,41,58`.
- UI labels: `apps/web/src/screens/OrgConnections.tsx:143-156`, `apps/web/src/components/ConnectDialog.tsx:95,129`, `apps/web/src/components/ConnectionRow.tsx:18-20,77`, `apps/web/src/screens/Setup1.tsx:847-868`, `apps/web/src/mocks/connection.ts:35-55`, `apps/web/src/screens/Profile.tsx:115`, `apps/web/src/components/LinkedAccountGroup.tsx:98`.
