# Connect Jira

Prepare a test Jira site, connect it to a deployed Agent Desk, and decide whether you need an Atlassian OAuth 2.0 (3LO) app.

**Applies to:** any deployed Agent Desk. QA is the worked example: `https://agent-desk-qa.myairi.app`. Everywhere below, `https://<your-agent-desk-host>` means your own address. It must be exactly the deployment's `PUBLIC_ORIGIN`.

Every fact has a source. `[code: ...]` is a file in this repo (full list at the end). `[docs: ...]` is an Atlassian page.

## Do you need the OAuth app? (one minute)

Jira is a **board only**: it has no code host, and a project can pair a Jira board with a repo from another provider. [code: `plugins/jira/src/manifest.ts:33`; `apps/api/src/projects/projects.service.ts:492-500`] Jira is not a way to sign in to Agent Desk. [code: `packages/core/src/config.ts:173`; no Atlassian code in `apps/api/src/auth/`]

| What a person wants                                                 | Needs the OAuth app?                                                                                                                                     | Why (source)                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| ------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Connect Jira, list its projects as boards, read comments by polling | **No.** Use "Use an Atlassian API token".                                                                                                                | Stores site, email and token; no deployment setting. [code: `plugins/jira/src/connect.ts:42-63`; `manifest.ts:11-23`; `board.ts:53-146`]                                                                                                                                                                                                                                                                                                      |
| Start a run from a Jira comment                                     | **Yes**, for the Profile **Link**                                                                                                                        | The commenter's Atlassian account must be linked to an Agent Desk user who may create runs, else the comment is ignored (`ignored_owner_unlinked`). A link is written only by the Profile **Link** flow, which uses the OAuth app. [code: `packages/core/src/access/run-owner.ts:135-147`; `apps/api/src/linked-accounts/linked-accounts.service.ts:214`; `plugins/jira/src/identity.ts:10-27`] There is no other way to link a Jira account. |
| Profile **Link** for Jira                                           | **Yes**                                                                                                                                                  | [code: `identity.ts:10-27`; `client.ts:215-219`]                                                                                                                                                                                                                                                                                                                                                                                              |
| Agent Desk comments shown as the person, not as a token account     | **Yes**, "Sign in with Atlassian" as the connect way. But then Profile **Link** cannot work (see "Callback rule"), so no run starts from a Jira comment. | [code: `manifest.ts:27`; `connect.ts:95`]                                                                                                                                                                                                                                                                                                                                                                                                     |

Without the OAuth app (no `JIRA_CLIENT_ID` or `JIRA_CLIENT_SECRET`), the app still starts and `jira-board` still loads. The Connect dialog still lists both ways, "Use an Atlassian API token" and "Sign in with Atlassian"; the second is not hidden, and choosing it fails. [code: `plugins/jira/src/config.ts:5-8,20-21`; `packages/core/src/config.ts:273-275`; `packages/core/src/providers/to-dto.ts:13`; `apps/web/src/components/ConnectDialog.tsx:129`; `client.ts:215-219`]

With a token, comments written by Agent Desk appear as the account that owns the token. [code: `connect.ts:50,60`; `board.ts:169`]

### Recommendation

1. **First test: token only.** Do sections 1, 3 and the token steps of 6. You can connect, list boards and poll comments. No run starts from a Jira comment yet.
2. **Add the OAuth app only to start runs from Jira comments.** Then connect Jira with the **API token**, and make the OAuth app for **Profile Link only**: callback `https://<your-agent-desk-host>/api/me/linked-accounts/jira/callback`, scope `read:me` only. Each commenter then links their Atlassian account on their Profile. This is the one setup where runs from Jira comments work today.
3. **Use "Sign in with Atlassian" as the connect way only if comments must show a person.** Then no run starts from Jira comments.

### Callback rule

An Atlassian app has one **Callback URL** field. [docs: https://developer.atlassian.com/cloud/jira/platform/oauth-2-3lo-apps/; request for more: https://jira.atlassian.com/browse/ECO-716] Agent Desk uses a different address for each flow, and the `redirect_uri` must match the saved one exactly:

| Flow                                  | Callback to register                                                  | Source                                                                  |
| ------------------------------------- | --------------------------------------------------------------------- | ----------------------------------------------------------------------- |
| Connect with "Sign in with Atlassian" | `https://<your-agent-desk-host>/api/connections/jira/callback`        | [code: `apps/api/src/connections/connections.service.ts:154-158`]       |
| Profile **Link**                      | `https://<your-agent-desk-host>/api/me/linked-accounts/jira/callback` | [code: `apps/api/src/linked-accounts/linked-accounts.service.ts:39-44`] |

One app, one deployment, one client id [code: `plugins/jira/src/config.ts:5-8`]. So pick one flow. Recommendation 2 picks Profile **Link**.

## 1. What you need first

1. An Atlassian account. Choose **Get it free** on https://www.atlassian.com/software/jira/pricing if you have none; the Free plan is "Free forever for 10 users". [docs: https://www.atlassian.com/software/jira/pricing]
2. The final address of the deployed Agent Desk, with `https://`, no trailing slash. Example: `https://agent-desk-qa.myairi.app`.
3. An Agent Desk org admin account, to connect Jira. The Connect button only shows for people who may connect. [code: `apps/web/src/components/ProviderCard.tsx:10,25`]
4. For the OAuth app only: a person (the operator) who can set environment variables on the deployment and restart it.

## 2. Step by step at Atlassian (only if you need the OAuth app)

Open https://developer.atlassian.com and sign in.

### 2.1 Create the app

[docs: https://developer.atlassian.com/cloud/jira/platform/oauth-2-3lo-apps/]

1. Click your profile icon (top right) and choose **Developer console**.
2. Open the **Create** dropdown and choose **OAuth 2.0 integration**.
3. Enter an app name, for example `Agent Desk QA`. Pick the **OAuth 2.0 (3LO)** grant type.
4. Create the app.

You should see: your app opens, with a left menu that has **Settings**, **Authorization**, **Permissions** and **Distribution**.

If you see no **OAuth 2.0 integration** entry: you are not in the Developer console. Check that you used your profile icon, then **Developer console**.

**Grant type.** If the creation form offers a choice, pick the **resource-level** grant. With it, consent "is limited to the specific site(s) they select on the consent screen" [docs: same page]. Agent Desk connects to the first site Atlassian lists for the grant [code: `plugins/jira/src/connect.ts:77-87`], so limiting the grant to the test site makes that site the one used. Check right away, for the connect way: after you connect (section 6.3), the connection must be named after your test site.

### 2.2 Set the callback URL

[docs: same page]

1. In the left menu choose **Authorization**.
2. Next to **OAuth 2.0 (3LO)** click **Configure**.
3. In **Callback URL**, enter the one for your choice (see "Callback rule"):

For Profile **Link** (recommendation 2):

```
https://<your-agent-desk-host>/api/me/linked-accounts/jira/callback
```

QA example: `https://agent-desk-qa.myairi.app/api/me/linked-accounts/jira/callback`

For "Sign in with Atlassian" as the connect way:

```
https://<your-agent-desk-host>/api/connections/jira/callback
```

4. Click **Save changes**.

Check: reopen **Configure**; the field shows the exact address, with no trailing slash.

### 2.3 Add the permissions (scopes)

[docs: same page; scope list: https://developer.atlassian.com/cloud/jira/platform/scopes-for-oauth-2-3LO-and-forge-apps/]

**Profile Link only (recommendation 2).** Agent Desk asks for `read:me` alone. [code: `plugins/jira/src/identity.ts:12`]

**"Sign in with Atlassian" as the connect way.** Agent Desk asks for these four. [code: `plugins/jira/src/connect.ts:5`]

```
read:jira-work write:jira-work read:me offline_access
```

| Scope             | What it is for                                       | Source                                                                                                            |
| ----------------- | ---------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------- |
| `read:jira-work`  | Read projects and issues, search issues and comments | [code: `plugins/jira/src/board.ts:60,100,118`]; [docs: "Read Jira project and issue data, search for issues…"]    |
| `write:jira-work` | Post comments as the person                          | [code: `board.ts:169`]; [docs: "post comments as the user"]                                                       |
| `read:me`         | Read the person's Atlassian account id and name      | [code: `identity.ts:20-26`]; [docs: "User Identity API … Add the read:me scope"]                                  |
| `offline_access`  | Get a refresh token                                  | [code: `connect.ts:123-131`]; [docs: "To receive a refresh token, add `offline_access` to the `scope` parameter"] |

How to add them:

1. In the left menu choose **Permissions**.
2. Next to **User Identity API** click **Add**, then **Configure**, and add `read:me`. [docs: "User Identity API"]
3. For the connect way only: next to the Jira API in the list click **Add**, then **Configure**, and use **Add** next to `read:jira-work` and `write:jira-work` (classic scopes). [docs: "Next to the API you want, click Add"]
4. Check: the **Permissions** page lists the APIs, and their scope lists show the scopes above.
5. `offline_access` is not added in the console. It is a word in the authorization request, and Agent Desk sends it. [docs: same page]

If Atlassian later says the app lacks a permission: go back to **Permissions**, add it, and authorize again. Users who already agreed must agree again to new scopes. [docs: same page]

### 2.4 Let other accounts authorize (distribution)

By default an app is private. Other people cannot authorize it. [docs: https://developer.atlassian.com/cloud/jira/platform/oauth-2-3lo-apps/]

1. In the left menu choose **Distribution**.
2. Turn on the toggle in the **Enable sharing** section.

You should see: a status like "Sharing: your app can be shared via link". [docs: same page]

Expect a warning: people who authorize an app Atlassian has not reviewed are told it "has not yet been reviewed by Atlassian". They can still continue. For QA this is fine. [docs: same page]

If the status reads "Not sharing: your app can't be shared via link", the toggle is still off. [docs: same page]

### 2.5 Copy the client id and secret

1. In the left menu choose **Settings**.
2. Copy **Client ID**.
3. Copy **Secret**. [docs: "Find this in Settings for your app in the developer console"]

Do not paste them into chat, an issue or a pull request. See section 4.

## 3. Prepare test data

Do this on a throwaway site, not a real company site. Agent Desk will post comments there.

1. **Site.** Sign up for the free Jira Cloud plan. Atlassian asks you to verify your email and choose a site name. The name becomes `<name>.atlassian.net`. Start from **Get it free** on https://www.atlassian.com/software/jira/pricing [docs: same page]. Verify your email when Atlassian asks, then type a site name when asked. After sign-up, check that you can open `https://<name>.atlassian.net`. The Free plan allows up to 10 users [docs: pricing page]. A free developer site is another option: https://www.atlassian.com/ondemand/signup/form?developer=true .
2. **Site must be Atlassian Cloud.** Agent Desk accepts only hosts ending in `.atlassian.net`. [code: `plugins/jira/src/client.ts:8,121`]
3. **Project.** In Jira, open **Projects** in the top bar and choose **Create project**, pick a template, give it a name and a key such as `QA`. If your Jira shows **Spaces** instead, hover over **Spaces** and select **Create space** [docs: https://support.atlassian.com/jira-software-cloud/docs/create-a-new-project/]. Check: the project opens and shows its key. Agent Desk needs a key of letters, digits and `_`, starting with a letter. [code: `plugins/jira/src/client.ts:6`]
4. **Test user.** Use the account that will authorize the app. It must be able to browse the project and add comments. Agent Desk uses that person's rights; a refusal (HTTP 403) makes the connection ask to reconnect. [code: `plugins/jira/src/client.ts` function `failure`]
5. **API token (needed for the token way).** Open https://id.atlassian.com/manage-profile/security/api-tokens , choose **Create API token**, give it a name, pick an expiry (1 to 365 days, default one year), choose **Create**, then **Copy to clipboard**. You cannot see it again. [docs: https://support.atlassian.com/atlassian-account/docs/manage-api-tokens-for-your-atlassian-account/]
6. Create one issue in the project, for example `QA-1`, to comment on later.

If you will connect with the OAuth app and your account reaches several Jira sites, Agent Desk uses **the first site Atlassian lists** and shows its name. You cannot choose. Use a test account that reaches only the test site. [code: `plugins/jira/src/connect.ts:77-87`; `docs/runbooks/platform-setup.md:53`] The site id (cloudId) comes from `GET https://api.atlassian.com/oauth/token/accessible-resources`. [docs: oauth-2-3lo-apps page]

## 4. The values to hand over (OAuth app only)

Give these to the operator through the **secrets channel**. Never paste them into an issue, a pull request, chat or an agent prompt. With the token way alone, there is nothing to hand over to the operator: you type the site, email and token in the Connect dialog yourself.

| Name                        | Where to find it                                         | Secret?                      |
| --------------------------- | -------------------------------------------------------- | ---------------------------- |
| `JIRA_CLIENT_ID`            | Developer console, your app, **Settings**, **Client ID** | No (send it with the secret) |
| `JIRA_CLIENT_SECRET`        | Developer console, your app, **Settings**, **Secret**    | **Yes**                      |
| Callback URL you registered | Section 2.2                                              | No                           |

Set both or neither: if either is empty, the OAuth flows fail. There are no other Jira variables. [code: `plugins/jira/src/config.ts:5-8,20-21`; `client.ts:215-219`]

## 5. What the operator does with them

1. Set `JIRA_CLIENT_ID` and `JIRA_CLIENT_SECRET` as environment variables on **both the api and the worker**. [code: `packages/core/src/providers/registry.ts:76-78`; `plugins/jira/src/index.ts:16`; `.env.example:45-47`]
2. Add `jira-board` to `PROVIDER_PLUGINS`, comma separated, for example `PROVIDER_PLUGINS=github-code,github-board,jira-board`. The default is `github-code,github-board`, so keep what is already there. This step is needed for the token way too. [code: `.env.example:53-57`; `packages/core/src/config.ts:140-150`]
3. Check `PUBLIC_ORIGIN` equals the address used in the callback URL, with `https://` and no trailing slash. [code: `packages/core/src/config.ts:82`]
4. Restart the api and the worker. [code: `docs/runbooks/platform-setup.md:47`]

## 6. Verify

### 6.1 Token way (no OAuth app)

1. Sign in as an org admin. Open **Settings**, **Connections**: `https://<your-agent-desk-host>/o/<org-slug>/settings/connections`. [code: `connections.service.ts:297`]

   You should see: under **Available tools** a card named **Jira** with **Connect**. [code: `apps/web/src/screens/OrgConnections.tsx:146`]

   If not: `jira-board` is not in `PROVIDER_PLUGINS`, or the api was not restarted.

2. Click **Connect** on **Jira**. The dialog is titled **Connect Jira**. Choose **Use an Atlassian API token**, click **Continue**, then fill **Jira site** (`https://<name>.atlassian.net`), **Account email** and **API token**, and click **Connect**. [code: `ConnectDialog.tsx:95,129`; `manifest.ts:12-22`]

   You should see: a Jira connection named after the site host. [code: `connect.ts:56`]

   If you see "Could not connect to Jira": check the site address (Atlassian Cloud only, no path), the email and the token. [code: `connect.ts:47-53`; `ConnectDialog.tsx:122`]

3. Create a project in Agent Desk and pick this connection as its **board**. You should see the Jira projects of the test site, with open ticket counts. [code: `board.ts:53-91`]
4. Set the project's trigger to **Polling**. Post a comment on `QA-1`. The comment is read on the next poll. [code: `board.ts:93-146`; `apps/web/src/screens/Setup1.tsx:89`] Without a linked commenter the comment is recorded and ignored; no run starts. [code: `run-owner.ts:135-137`]

### 6.2 Profile Link (OAuth app, recommendation 2)

1. Open your **Profile**. Under Jira, click **Link**. [code: `apps/web/src/components/LinkedAccountGroup.tsx:98`]

   You should see: Atlassian's page `https://auth.atlassian.com/authorize?...` asking for `read:me`, with your test site to select. [code: `client.ts:201-212`]

2. Approve. You return to your Profile with the Jira account linked, shown by your Atlassian name. [code: `linked-accounts.service.ts:214-216`]

   If Atlassian reports a callback mismatch: the saved Callback URL is not exactly `https://<your-agent-desk-host>/api/me/linked-accounts/jira/callback`.

3. Make sure that person may create runs on the project (role with `run:create`). [code: `run-owner.ts:140-147`]
4. Post a command comment on `QA-1` as that Atlassian account. After the next poll a run starts for the ticket. [code: `run-owner.ts:136`; `board.ts:131-143`]

### 6.3 "Sign in with Atlassian" as the connect way (OAuth app, other callback)

1. In the Connect dialog choose **Sign in with Atlassian** and click **Continue**. [code: `manifest.ts:26`]

   You should see: Atlassian's authorize page with the four permissions. If the dialog shows an error at once instead, `JIRA_CLIENT_ID` or `JIRA_CLIENT_SECRET` is empty on the api. [code: `client.ts:215-219`]

2. On the consent screen, select your test site [docs: "The consent screen currently requires the user to select the site where they want to install the app"] and approve.

   You should see: a Jira connection named after the site, acting as your Atlassian display name. [code: `connect.ts:89-97`]

   Check that the name is your test site. If it is another, the account reaches several sites and Agent Desk takes the first Atlassian lists: disconnect, and use an account that reaches only the test site. [code: `connect.ts:77-87`]

## How events arrive

The Jira plugin supports webhook and polling [code: `plugins/jira/src/manifest.ts:32`]. Use **polling** for a connection made with "Sign in with Atlassian".

- **Polling:** each poll searches the project for issues updated since the last check and reads new comments, up to 50 issues per poll. [code: `plugins/jira/src/board.ts:7,100-102`]
- **Why not webhook for the OAuth way:** Atlassian says OAuth 2.0 apps register webhooks through `/rest/api/3/webhook`, need the scopes of every event, and the registration expires after 30 days; OAuth 2.0 webhooks use bearer authentication, not `X-Hub-Signature` [docs: https://developer.atlassian.com/cloud/jira/platform/webhooks/]. Agent Desk does not do that: it asks the site for an admin webhook (`/rest/webhooks/1.0/webhook`) with a `secret` and checks `X-Hub-Signature` [code: `connect.ts:141-149`; `webhook.ts:87-91`]. If the site refuses, the api logs `webhook registration failed` and polling continues [code: `connections.service.ts:432-437`]. Do not rely on a webhook for this connection.
- **Token way:** the admin webhook is the kind Atlassian documents with a `secret` and the `X-Hub-Signature` header [docs: same page]. One hook is added for the whole site (account scope, not per board) when a project side saves Webhook. It is registered only if the account can create admin webhooks. The site must reach `https://<your-agent-desk-host>/webhooks/jira/<org>/<connection>` [code: `connections.service.ts:428`]. If it does not, polling still works.

## Troubleshooting

| Symptom                                                                                  | Cause and fix                                                                                                                                                          | Source                                                                                      |
| ---------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------- |
| No **Jira** card                                                                         | `jira-board` missing in `PROVIDER_PLUGINS`, or api not restarted                                                                                                       | [code: `registry.ts`, `.env.example:55`]                                                    |
| Choosing **Sign in with Atlassian** fails at once, never reaching Atlassian              | `JIRA_CLIENT_ID` or `JIRA_CLIENT_SECRET` is empty on the api. Set both, restart                                                                                        | [code: `client.ts` `oauthClient`; `config.ts:20-21`]                                        |
| Atlassian says the callback URL is invalid or does not match                             | The saved **Callback URL** differs from `<PUBLIC_ORIGIN>/api/connections/jira/callback` (scheme, host, path, trailing slash). Fix the console value or `PUBLIC_ORIGIN` | [docs: "must match it exactly"]; [code: `connections.service.ts:154-158`]                   |
| Another person cannot authorize, or cannot see the app                                   | **Distribution** sharing is off. Turn on **Enable sharing**                                                                                                            | [docs: oauth-2-3lo-apps]                                                                    |
| Atlassian shows "has not yet been reviewed"                                              | Expected for an unreviewed app. Continue                                                                                                                               | [docs: same page]                                                                           |
| Connect returns an error after you accept; no connection                                 | Token exchange failed (wrong secret, or the callback sent differs). Check the secret and the callback URL                                                              | [code: `client.ts` `oauthExchange` returns `reauth` on a bad answer]                        |
| Connect fails with "not found"                                                           | No Jira Cloud site came back for the account, or it does not end in `.atlassian.net`                                                                                   | [code: `connect.ts:87`; `client.ts:8`]                                                      |
| Connected to the wrong site                                                              | OAuth uses the first site Atlassian lists. Use an account that reaches one site, or the API token way                                                                  | [code: `connect.ts:77-87`]                                                                  |
| Connection shows needs reconnect                                                         | Token refused (401/403) or refresh failed. Atlassian rotates the refresh token on each use and expires it after 90 days of inactivity; connect again                   | [code: `client.ts` `failure`; `connect.ts:123-131`]; [docs: "inactivity expiry is 90 days"] |
| Comments are not seen quickly                                                            | Set the project to **Polling** and wait for the next poll                                                                                                              | [code: `connections.service.ts:432-437`]                                                    |
| Api log: `webhook registration failed provider=jira`                                     | Site refused the webhook call (admin right needed)                                                                                                                     | [code: same; `docs/runbooks/platform-setup.md:54`]                                          |
| Profile **Link** for Jira fails with a callback error                                    | The saved Callback URL is the connect one. Profile **Link** needs `/api/me/linked-accounts/jira/callback`; an app holds only one callback (see "Callback rule")        | [code: `linked-accounts.service.ts:39-44`]; [docs: oauth-2-3lo-apps; ECO-716]               |
| Profile **Link** shows an error at once                                                  | `JIRA_CLIENT_ID` or `JIRA_CLIENT_SECRET` is empty on the api                                                                                                           | [code: `client.ts:215-219`; `linked-accounts.service.ts:129-132`]                           |
| A Jira comment starts no run                                                             | The commenter's Atlassian account is not linked to an Agent Desk user, or that user lacks `run:create` on the project. Link on the Profile (6.2)                       | [code: `run-owner.ts:135-147`]                                                              |
| Choosing "Sign in with Atlassian" fails at once while "Use an Atlassian API token" works | The OAuth app is not configured. Use the token way, or hand over the values (section 4)                                                                                | [code: `client.ts:215-219`]                                                                 |
| API token way says site not found                                                        | The site must be like `https://your-team.atlassian.net`, no path                                                                                                       | [code: `client.ts:parseSite`; `manifest.ts:18`]                                             |

## Sources

Atlassian docs (fetched 2026-12-07):

- https://developer.atlassian.com/cloud/jira/platform/oauth-2-3lo-apps/ (create app, Authorization, Permissions, Settings, Distribution, offline_access, accessible-resources)
- https://developer.atlassian.com/cloud/jira/platform/scopes-for-oauth-2-3LO-and-forge-apps/ (scope meanings)
- https://developer.atlassian.com/cloud/jira/platform/webhooks/ (admin vs OAuth 2.0 webhooks)
- https://support.atlassian.com/atlassian-account/docs/manage-api-tokens-for-your-atlassian-account/ (API tokens)
- https://www.atlassian.com/ondemand/signup/form?developer=true (developer site sign-up)
- https://www.atlassian.com/software/jira/pricing (free plan, Get it free)
- https://support.atlassian.com/jira-software-cloud/docs/create-a-new-project/ (create project)
- https://jira.atlassian.com/browse/ECO-716 (one callback URL per app)

App code (in this repo):

- `plugins/jira/src/config.ts:5-8,16-23` (JIRA_CLIENT_ID, JIRA_CLIENT_SECRET, both optional)
- `plugins/jira/src/manifest.ts:10-35` (connect ways, intake, board only, identity)
- `plugins/jira/src/connect.ts:5,65-98,100-135,141-149` (scopes, first site, refresh, webhook)
- `plugins/jira/src/client.ts:6-10,121-130,191-203,205-260` (site rules, authorize URL, token exchange)
- `plugins/jira/src/identity.ts:10-27` (Profile link, `read:me`)
- `packages/core/src/access/run-owner.ts:123-149`; `packages/core/src/access/linked-user.ts:8-16`; `packages/core/src/intake/process-ticket-event.ts:596-612` (a run needs a linked owner with `run:create`)
- `apps/api/src/projects/projects.service.ts:492-500` (board from another provider)
- `packages/core/src/providers/to-dto.ts:13`; `packages/core/src/config.ts:273-275` (both connect ways always listed; config optional)
- `plugins/jira/src/board.ts:51-175` (projects, polling, comment)
- `plugins/jira/src/webhook.ts:13-96` (signature, comment parse)
- `packages/core/src/providers/builtin.ts:4-12`; `packages/core/src/providers/registry.ts:76-78`
- `packages/core/src/config.ts:82,140-150`
- `apps/api/src/connections/connections.service.ts:154-158,262-300,417-441`
- `apps/api/src/connections/connections.controller.ts:33`
- `apps/api/src/linked-accounts/linked-accounts.service.ts:39-44`; `linked-accounts.controller.ts:45`
- `apps/api/src/intake/webhooks.controller.ts:100`
- `apps/web/src/components/ConnectDialog.tsx:95,129`; `apps/web/src/screens/OrgConnections.tsx:146`
- `.env.example:45-57`; `docs/runbooks/platform-setup.md:45-54`
- `docs/superpowers/specs/2026-12-04-multi-provider-projects-design.md` (BR-15, BR-37)
