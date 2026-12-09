# Connect GitLab to a deployed Agent Desk

Set up GitLab so people can connect repositories and boards (issues) from GitLab, start runs from GitLab comments, and link their GitLab account, in a deployed Agent Desk. For the full setup you create one **OAuth application** at GitLab, hand its two values to the operator, and check that it works. A first test needs no OAuth application: see the next section.

**Applies to:** a deployed Agent Desk reachable on a public `https://` address. Write that address as `https://<your-agent-desk-host>`. Worked example: the QA address `https://agent-desk-qa.myairi.app`. For a laptop and the fake provider, see [local-dev.md](local-dev.md) instead.

Every fact has a source: a file path with line numbers for the app, or a `docs.gitlab.com` / GitLab source link for GitLab. The full list is in [Sources](#sources).

## Do you need the OAuth application?

| What a person wants to do                                            | Needs the OAuth app? | Why, and source                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| -------------------------------------------------------------------- | -------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Connect GitLab with a pasted token, and list repositories and boards | **No**               | The token way never calls the OAuth code (`plugins/gitlab/src/connect.ts:29-50`). Only authorize and code exchange need the id and secret (`plugins/gitlab/src/client.ts:164-184`).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| Create a project with a GitLab repository and a GitLab board         | **No**               | Project creation checks only that the connection offers code and board and that the repo and board are listed (`apps/api/src/projects/projects.service.ts:486-520`). A token connection offers both (`connect.ts:25,44`).                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| Receive comments by webhook or by polling                            | **No**               | The hook is registered with the token (`connect.ts:113-130`); polling uses the token.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| **Start a run from a comment**                                       | **Yes**              | A run starts only for a commenter whose GitLab account is linked to an Agent Desk user. Otherwise the comment is ignored as `ignored_owner_unlinked` (`packages/core/src/access/run-owner.ts:135-137`, `linked-user.ts:8-16`, `packages/core/src/intake/process-ticket-event.ts:597-611`). A link is stored only by the Profile link flow (`apps/api/src/linked-accounts/linked-accounts.service.ts:207-217`), and for GitLab that flow is an OAuth sign-in (`plugins/gitlab/src/identity.ts:7-19`, `client.ts:183`). There is no other way to link, and no screen or route that starts a run by hand (`apps/api/src/runs/runs.controller.ts` has stop, close, cancel, finish and resume only). |
| Link a GitLab account on the Profile page                            | **Yes**              | `plugins/gitlab/src/identity.ts:7-19`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| Comments and merge requests that show a person's username            | **Yes**              | Only the "Sign in with GitLab" connection records who it acts as (`connect.ts:66`); a token connection acts as nobody in particular (`connect.ts:47`).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |

**What a token-only connection shows on GitLab.** Comments, branches and merge requests are made with the pasted token (`code.ts:316-319`, `skills.ts:188-222`), so GitLab shows the token's own user: the bot user of a project or group access token, or the owner of a personal access token.

**Recommendation.**

1. **First test: token only.** Use it to check that GitLab is reachable, that repositories and boards list, that a project can be created, and that the webhook is registered. It needs no GitLab application. Skip steps 2 to 5 and sections 6b, 6d (polling part) and 6e. Follow section 7 and 6b-token.
2. **Real use: create the OAuth application.** Without it no one can link a GitLab account, so no comment starts a run. Set it up as well if you want comments and merge requests to show a person.
3. The token connection and the OAuth application work together: the token serves the connection, the application serves linking.

Without the OAuth application, the **Connect GitLab** dialog still offers **Sign in with GitLab** and the Profile page still offers **Link**, because both come from the plugin's fixed list (`packages/core/src/providers/to-dto.ts:5-15`). Choosing either fails, because the plugin answers `unavailable` when the id or secret is missing (`client.ts:176-180`; for Profile, `linked-accounts.service.ts:154-166`). The app itself starts normally: all three GitLab variables are optional (`config.ts:7-11`).

## What GitLab connects, in short

Agent Desk offers two ways to connect GitLab (`plugins/gitlab/src/manifest.ts:9-26`):

| Way                                     | Needs the OAuth application? | What it does                                                                                                     |
| --------------------------------------- | ---------------------------- | ---------------------------------------------------------------------------------------------------------------- |
| **Use a project or group access token** | No                           | The admin pastes a token. Agent Desk acts with that token (not as a person).                                     |
| **Sign in with GitLab**                 | **Yes**                      | The admin authorizes on GitLab. Agent Desk acts as that person. Comments and merge requests show their username. |

Linking your own GitLab account on the Profile page also uses the OAuth application (`plugins/gitlab/src/identity.ts:4-11`). GitLab is **not** a way to sign in to Agent Desk itself: it offers connect and link only.

Steps 1 to 6 are about the OAuth application. Section 7 says what a pasted token needs.

There is no webhook to set up by hand. Agent Desk creates the GitLab webhook itself when a project side saves Webhook (see [Webhooks and polling](#webhooks-and-polling)).

## 1. What you need first

- [ ] The public address of Agent Desk, with `https://` and no trailing slash. Example: `https://agent-desk-qa.myairi.app`. It must be exactly the value the operator has set as `PUBLIC_ORIGIN` (`packages/core/src/config.ts:82`). The redirect URLs below are built from it.
- [ ] A GitLab account with the **Owner** role in a GitLab group. Create the application in that group (a group-owned application does not disappear when a person leaves). GitLab's docs name the Owner role for group-owned applications ([OAuth applications](https://docs.gitlab.com/integration/oauth_provider/)). If you have no group, use the user-owned path in step 3.
- [ ] For a self-hosted GitLab: its address, which **must start with `https://`**. The plugin refuses any other scheme, and also an address with a query, a `#` part, or a user name or password in it (`plugins/gitlab/src/config.ts:31-33`). A path prefix is allowed (`config.ts:35`).
- [ ] The name of the person (the operator) who will receive the two secret values.

## 2. Work out the two redirect URLs

Agent Desk builds the redirect URL from `PUBLIC_ORIGIN`. There are **two** URLs, one for each use of the application:

| Use                                            | Redirect URL                                                            | Source                                                                                                                                 |
| ---------------------------------------------- | ----------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------- |
| Admin connects GitLab (Settings > Connections) | `https://<your-agent-desk-host>/api/connections/gitlab/callback`        | `apps/api/src/connections/connections.service.ts:153-158`, route `apps/api/src/connections/connections.controller.ts:33`               |
| A person links their account (Profile)         | `https://<your-agent-desk-host>/api/me/linked-accounts/gitlab/callback` | `apps/api/src/linked-accounts/linked-accounts.service.ts:39-44`, route `apps/api/src/linked-accounts/linked-accounts.controller.ts:45` |

Worked example for QA:

```text
https://agent-desk-qa.myairi.app/api/connections/gitlab/callback
https://agent-desk-qa.myairi.app/api/me/linked-accounts/gitlab/callback
```

Both must be registered on the one application. The code sends the same redirect URL to GitLab when the person is sent to authorize and again when the code is exchanged (`plugins/gitlab/src/client.ts:164-172,183`). GitLab requires that "The `redirect_uri` must match the `redirect_uri` used in the original authorization request" ([OAuth 2.0 API](https://docs.gitlab.com/api/oauth2/)).

## 3. Step-by-step at GitLab

The menu paths are quoted from [OAuth applications](https://docs.gitlab.com/integration/oauth_provider/). The same steps work on gitlab.com and on a self-hosted GitLab: use your own GitLab address in place of `https://gitlab.com`.

**Group-owned (preferred)**

1. Open the group.
2. In the group, select **Settings** > **Applications**.
3. Select **Add new application**.

**User-owned (if you have no group)**

1. Select your avatar (upper-right) > **Edit profile**.
2. Select **Access** > **Applications**.
3. Select **Add new application**.

Do **not** use the instance-wide path (**Admin** > **Applications**, self-hosted only). It is for applications marked "trusted" that skip the authorization page, and Agent Desk does not need that.

Fill the form:

| Field                    | Value                                                                                                                                                                                                                                                                               | Source                                                                                                                                                                                        |
| ------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Name**                 | Any clear name, for example `Agent Desk QA`.                                                                                                                                                                                                                                        | [docs](https://docs.gitlab.com/integration/oauth_provider/)                                                                                                                                   |
| **Redirect URI**         | Both URLs from step 2, **one per line**. The form's own help text reads "Use one line per URI".                                                                                                                                                                                     | [form source](https://gitlab.com/gitlab-org/gitlab/-/raw/master/app/views/shared/doorkeeper/applications/_form.html.haml)                                                                     |
| **Confidential**         | **Tick it.** The form's help text says to enable it "for confidential applications exclusively used by a trusted backend server that can securely store the client secret". Agent Desk is that: the api sends the secret from its server (`plugins/gitlab/src/client.ts:183-184`).  | [form source](https://gitlab.com/gitlab-org/gitlab/-/raw/master/app/views/shared/doorkeeper/applications/_form.html.haml), [Applications API](https://docs.gitlab.com/api/user_applications/) |
| **Trusted**              | Leave it off (it exists only in the admin area).                                                                                                                                                                                                                                    | [docs](https://docs.gitlab.com/integration/oauth_provider/)                                                                                                                                   |
| **Scopes**               | Tick **`api`** and **`read_user`**, nothing else. Agent Desk asks for `api` when an admin connects as a person (`plugins/gitlab/src/connect.ts:74`) and for `read_user` when a person links an account (`plugins/gitlab/src/identity.ts:9`). Both names are in GitLab's scope list. | [docs](https://docs.gitlab.com/integration/oauth_provider/)                                                                                                                                   |
| Fine-grained permissions | If your GitLab version shows a fine-grained permissions option, leave it off. GitLab says that "An application without fine-grained permissions is a legacy application, and its tokens have the scopes that the client requests", which is what Agent Desk expects.                | [docs](https://docs.gitlab.com/integration/oauth_provider/)                                                                                                                                   |

Select **Save application**. GitLab then shows the **Application ID** and the **Secret** (select **Copy** in the **Secret** field).

What you should see: a page for the new application with an **Application ID**, a **Secret**, and both redirect URLs listed.
If not: GitLab says you may not add an application. A group needs its Owner: ask one, or use the user-owned path. If only one redirect URL is listed, edit the application and put the second on its own line.

## 4. The values to hand over

| Name                   | Where to find it                                                                                        | Secret?                          | Required?                                                   |
| ---------------------- | ------------------------------------------------------------------------------------------------------- | -------------------------------- | ----------------------------------------------------------- |
| `GITLAB_CLIENT_ID`     | GitLab, the application page, field **Application ID**                                                  | No (but do not post it publicly) | Needed for **Sign in with GitLab** and for linking accounts |
| `GITLAB_CLIENT_SECRET` | GitLab, the application page, field **Secret** (select **Copy**)                                        | **Yes**                          | Same as above                                               |
| `GITLAB_BASE_URL`      | Self-hosted only: your GitLab address, `https://...`, no trailing slash. Leave it empty for gitlab.com. | No                               | Optional. Empty means `https://gitlab.com`                  |

Sources: names and optional status in `plugins/gitlab/src/config.ts:7-11`; default host `config.ts:4` and `.env.example:40-43`; the variables are listed in `docs/superpowers/specs/2026-12-04-multi-provider-projects-design.md:393-395`.

If the id or the secret is missing, **Sign in with GitLab** and account linking are unavailable (`plugins/gitlab/src/client.ts:176-180`). The pasted-token way does not use them.

**How to hand them over.** The Secret is a password.

- Never paste it into an issue, a pull request, a chat or an agent prompt (same rule as [connect-github-app-local.md](connect-github-app-local.md), section 2, and [security.md](../conventions/security.md)).
- Give the **Secret** to the operator only through the team's secrets channel.
- Send the Application ID and the self-hosted address the same way; it is simplest to keep the three together.

## 5. What the operator does with them

1. Set these on **both the api and the worker**. Each reads them from its process environment (`apps/api/src/providers/plugin-host.module.ts:28-32`, `apps/worker/src/worker.module.ts:42`).

   ```sh
   GITLAB_CLIENT_ID=<Application ID>
   GITLAB_CLIENT_SECRET=<Secret>
   GITLAB_BASE_URL=            # empty for gitlab.com; self-hosted: https://gitlab.example.com
   ```

   Keep `GITLAB_CLIENT_SECRET` in a secret store, never in a plain config file.

2. Add the GitLab plugin ids to `PROVIDER_PLUGINS`, a comma-separated list (`packages/core/src/config.ts:139-150`, `.env.example:49-53`). Use `gitlab-code` for repositories and `gitlab-board` for issues. Keep the ids already there. Example:

   ```sh
   PROVIDER_PLUGINS=github-code,github-board,gitlab-code,gitlab-board
   ```

   A connection offers only the capabilities whose id is listed (`packages/core/src/providers/registry.ts:43-45`). An unknown id stops startup (`registry.ts:38`). A `fake-*` id is refused in production (`config.ts:237-243`).

3. Check that `PUBLIC_ORIGIN` equals the address used in step 2, exactly.
4. Restart the api and the worker. Each builds its provider list once, when it starts, from its environment (`plugin-host.module.ts:28-32`, `worker.module.ts:42`), so a running process does not see new values.

## 6. Verify

You need an Agent Desk account that may create connections (`connection:create`; without it the **Connect** button is hidden, `apps/web/src/features/connections/connections.route.test.tsx:63-67`).

### 6a. The tool appears

1. Open `https://<your-agent-desk-host>/o/<your-org-slug>/settings/connections` (`apps/api/src/connections/connections.service.ts:297`). The page title is **Connections**.
2. Under the available tools, find the **GitLab** card with a **Connect** button.

What you should see: a GitLab card.
If not: see Troubleshooting, first two rows.

### 6b. Connect as a person (tests the OAuth application)

1. On the GitLab card select **Connect**. A dialog **Connect GitLab** opens and asks **How should Agent Desk connect?** (`apps/web/src/components/ConnectDialog.tsx:129`).
2. Choose **Sign in with GitLab**, then select **Continue**.
3. GitLab opens its authorization page for your application. Approve the request on that page.
4. You come back to the Connections page. A banner says **Connected GitLab.** (`apps/web/src/app/routes/o.$org.settings.connections.tsx:172`) and the connection shows your GitLab username.

If not: a banner says **Could not connect GitLab.** (`o.$org.settings.connections.tsx:168`), or GitLab complains about the redirect URI. See Troubleshooting.

### 6b-token. Connect with a pasted token (no OAuth application)

1. Create the token as in section 7.
2. On the GitLab card select **Connect**, choose **Use a project or group access token**, select **Continue**, paste the token in **Access token**, and select **Connect**.

What you should see: a **Connected GitLab.** banner, and a connection named after your GitLab username (a personal token) or the group (a project or group token) (`connect.ts:43`).
If not: see Troubleshooting, "reconnect".

### 6c. List repositories and a board

1. Start creating a project. Choose GitLab as the repository source and pick the connection.
2. The repository list must show your GitLab projects where you have at least the Developer role (`plugins/gitlab/src/code.ts:190`).
3. Choose GitLab as the board. The board list shows your GitLab projects where you are a member (`plugins/gitlab/src/board.ts:114`); the board is the project's issues (`board.ts:72`).

What you should see: your GitLab projects in both lists.
If not: see Troubleshooting, "list is empty".

### 6d. Webhook or polling check

GitLab supports both **Webhook** and **Polling** (`plugins/gitlab/src/manifest.ts:27`). Read [Webhooks and polling](#webhooks-and-polling) first.

1. Polling check (needs the OAuth application and a linked account, see the table at the top): in project setup choose **Polling** with the shortest interval. Post a comment that starts a run on an issue or merge request of a throwaway GitLab project. The run starts on the next poll. (The command words depend on your project; the GitHub runbook uses `/code-review`, see [connect-github-app-local.md](connect-github-app-local.md) section 3.)
2. Webhook check: in GitLab open the project, then **Settings** > **Webhooks** ([docs](https://docs.gitlab.com/user/project/integrations/webhooks/)). A hook with URL `https://<your-agent-desk-host>/webhooks/gitlab/<org id>/<connection id>` must be listed. With the OAuth application and a linked account, post a comment on an issue there: the run starts at once, not at the next poll. With a token only, the listed hook is the check.

### 6e. Link your account on the Profile page

1. Open `https://<your-agent-desk-host>/profile`.
2. In the GitLab section select **Link** (**Link another GitLab account** if one is already linked; `apps/web/src/components/LinkedAccountGroup.tsx:98`). This uses the second redirect URL and the `read_user` scope; Agent Desk keeps only your id and username (`plugins/gitlab/src/identity.ts:4`).

What you should see: a banner **Linked @your-username** (`apps/web/src/screens/Profile.tsx:222`).

## 7. If you paste an access token instead

The token way needs no OAuth application. Create the token at GitLab and paste it in the **Connect GitLab** dialog under **Use a project or group access token**, in the field **Access token**.

- **Scope:** tick **`api`**. Agent Desk reads and writes issues and merge requests, commits files, and registers webhooks over the REST API (`plugins/gitlab/src/board.ts:158`, `code.ts:316-319`, `skills.ts:188-222`, `connect.ts:126`). For Git over HTTP, GitLab says: "The `api` scope also grants these permissions" ([personal access tokens](https://docs.gitlab.com/user/profile/personal_access_tokens/)).
- **Role:** choose **Maintainer**. Agent Desk registers webhooks only on projects where the token has at least Maintainer (`connect.ts:9,116`), and GitLab says creating a project webhook needs the Maintainer or Owner role ([Webhooks](https://docs.gitlab.com/user/project/integrations/webhooks/)). With a lower role the connection works but uses polling only.
- **Project token:** in the project, **Settings** > **Access tokens** > **Add new token**, then **Create project access token** ([project access tokens](https://docs.gitlab.com/user/project/settings/project_access_tokens/)).
- **Group token:** in the group, **Settings** > **Access tokens** > **Add new token**, then **Create group access token** ([group access tokens](https://docs.gitlab.com/user/group/settings/group_access_tokens/)).
- **Plan:** on gitlab.com, project and group access tokens need a Premium or Ultimate subscription. On a self-managed GitLab any license works (same two pages).

## Webhooks and polling

- **Agent Desk registers the webhook itself** for a project when a project side saves Webhook (`packages/core/src/providers/webhook-registration.ts`, `plugins/gitlab/src/connect.ts:113-130`). You do not create it by hand, and the operator sets no webhook secret.
- **The URL** is `https://<your-agent-desk-host>/webhooks/gitlab/<org id>/<connection id>` (`packages/core/src/providers/webhook-registration.ts`, route `apps/api/src/intake/webhooks.controller.ts:100`).
- **The secret** is 32 random bytes as hex that Agent Desk creates and stores itself (`apps/api/src/connections/connections.service.ts:424`). It is sent as the GitLab **Secret token**, which GitLab returns in the `X-Gitlab-Token` header. GitLab's docs say "The `X-Gitlab-Token` HTTP header is still sent if a secret token is configured" ([Webhooks](https://docs.gitlab.com/user/project/integrations/webhooks/)). Agent Desk compares it in constant time (`plugins/gitlab/src/webhook.ts:25-28,145-150`). A reconnect keeps the same secret. A request with no or a wrong token gets 401.
- **Which projects:** the project of each repository or board whose project side saves Webhook, where the connected account has at least the Maintainer role; there is no cap. A project that already has a hook with the same URL is skipped.
- **Which events:** only comments (`note_events: true`) on issues and merge requests, with SSL verification on (`connect.ts:127`). GitLab sends comment events with `X-Gitlab-Event: Note Hook` ([webhook events](https://docs.gitlab.com/user/project/integrations/webhook_events/)), which the plugin accepts (`webhook.ts:54`). System notes, edited comments and all other events are ignored (`webhook.ts:54-79`). The author must be a project member with at least the Developer role to count as trusted (`webhook.ts:7-13`).
- **If registering fails,** the side shows "No webhook on GitLab" with the reason on the project's Agent tab, where it can be switched to Polling, and the api log carries a `webhook registration` line with `status` and `reason` (`packages/core/src/providers/webhook-registration.ts`). Connecting registers nothing. Polling still works.
- **Reach:** GitLab must be able to reach `https://<your-agent-desk-host>`. On a self-managed GitLab, requests to local network addresses are blocked by default. If Agent Desk is on one, an administrator must go to **Admin** > **Settings** > **Network**, expand **Outbound requests**, and select **Allow requests to the local network from webhooks and integrations** ([webhook security](https://docs.gitlab.com/security/webhooks/)). If the hook still cannot reach Agent Desk, use **Polling**.

## Troubleshooting

| Symptom                                                                   | Cause and fix                                                                                                                                                                                                                                                                                                      | Source                                                                                                                                                              |
| ------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| No GitLab card on Connections                                             | `PROVIDER_PLUGINS` has neither `gitlab-code` nor `gitlab-board`, or the api was not restarted. Add the ids and restart.                                                                                                                                                                                            | `packages/core/src/providers/registry.ts:43-45`                                                                                                                     |
| Api will not start, error about unknown plugin ids                        | A typo in `PROVIDER_PLUGINS`. Valid ids are `gitlab-code` and `gitlab-board`.                                                                                                                                                                                                                                      | `registry.ts:38`                                                                                                                                                    |
| **Sign in with GitLab** fails at once, nothing opens on GitLab            | `GITLAB_CLIENT_ID` or `GITLAB_CLIENT_SECRET` is empty or missing on the api. Set both and restart.                                                                                                                                                                                                                 | `plugins/gitlab/src/client.ts:176-180`, `config.ts:36-37`                                                                                                           |
| The whole GitLab plugin is unavailable                                    | `GITLAB_BASE_URL` is not a valid `https://` address (http, a query, a `#`, or credentials in it). Fix the value.                                                                                                                                                                                                   | `plugins/gitlab/src/config.ts:21-33`                                                                                                                                |
| GitLab says the redirect URI is wrong or invalid                          | A registered URL differs from the one the app sends. Re-check step 2 character by character. It must start with exactly the `PUBLIC_ORIGIN` value, and both URLs must be on the application, one per line.                                                                                                         | `connections.service.ts:153-158`, [OAuth 2.0 API](https://docs.gitlab.com/api/oauth2/)                                                                              |
| Banner **Could not connect GitLab.**                                      | The exchange of the GitLab code failed, or no code came back. Likely a wrong Secret (at GitLab, select **Renew secret**, then update `GITLAB_CLIENT_SECRET` and restart), or a changed redirect URL. The api log carries a code, never GitLab's own text.                                                          | `plugins/gitlab/src/connect.ts:52-58`, `client.ts:183`, `connections.service.ts:117-125`, [OAuth applications](https://docs.gitlab.com/integration/oauth_provider/) |
| The connection later asks to reconnect                                    | GitLab answered 401 or 403 (token expired or revoked, or missing scope or role). Access tokens last two hours and are renewed with a refresh token that changes on every use. If the renewal fails the owner must reconnect.                                                                                       | `client.ts:60-76`, `connect.ts:94-102`, [OAuth 2.0 API](https://docs.gitlab.com/api/oauth2/)                                                                        |
| Repository or board list is empty                                         | The account is a member of no project (for repositories, with at least Developer), or the pasted token reaches none.                                                                                                                                                                                               | `connect.ts:33-40`, `code.ts:190`, `board.ts:114`                                                                                                                   |
| Webhook missing in GitLab > Settings > Webhooks                           | The account is not Maintainer or Owner on that project, the project side is on Polling, or registration failed (the side's warning on the Agent tab and the api log line `webhook registration` give the reason). Raise the role and save the side as Webhook again. Self-managed: see "Reach" above.              | `connect.ts:9-10,113-130`, `packages/core/src/providers/webhook-registration.ts`                                                                                    |
| A comment in GitLab does nothing                                          | Only new comments on issues and merge requests count, and the author must be a project member with at least Developer. The author must also have linked their GitLab account on the Profile page, which needs the OAuth application (see the table at the top). A delivery with a wrong `X-Gitlab-Token` gets 401. | `webhook.ts:7-13,54-79,145-150`, `packages/core/src/access/run-owner.ts:135-137`                                                                                    |
| **Sign in with GitLab** or **Link** fails and no OAuth application is set | The id or secret is missing on the api. Create the application (steps 2 to 5), or use the token way.                                                                                                                                                                                                               | `client.ts:176-180`                                                                                                                                                 |

## Sources

Agent Desk code (paths relative to the repo root):

- `packages/core/src/access/run-owner.ts:123-149`, `packages/core/src/access/linked-user.ts:8-16`, `packages/core/src/intake/process-ticket-event.ts:596-611`: a run needs a linked commenter holding `run:create`.
- `apps/api/src/linked-accounts/linked-accounts.service.ts:154-166,207-217`, `apps/api/src/runs/runs.controller.ts:88-116`, `apps/api/src/projects/projects.service.ts:486-520`, `packages/core/src/providers/to-dto.ts:5-15`: link flow, run routes, project creation, connect list.
- `plugins/gitlab/src/manifest.ts:3-30`: connect ways, intake modes.
- `plugins/gitlab/src/config.ts:4-39`: env var names, default host, https rule.
- `plugins/gitlab/src/connect.ts:9-10,33-40,52-58,74,94-102,113-130`: OAuth scope `api`, webhook registration (Maintainer, 20 projects, note events).
- `plugins/gitlab/src/identity.ts:4-20`: link scope `read_user`.
- `plugins/gitlab/src/client.ts:60-76,164-184`: error mapping, authorize URL, `unavailable` without id and secret, token exchange with the secret.
- `plugins/gitlab/src/webhook.ts:7-28,54-79,143-163`: `X-Gitlab-Token`, note events only, Developer rule.
- `plugins/gitlab/src/code.ts:190,316-319`, `board.ts:72,114,158`, `skills.ts:188-222`: what the plugin lists and writes.
- `apps/api/src/connections/connections.service.ts:117-125,153-158,297,424`: redirect URL for connect, Connections page path, webhook URL and secret.
- `apps/api/src/connections/connections.controller.ts:33,77-87`: callback route.
- `apps/api/src/linked-accounts/linked-accounts.service.ts:39-44`, `linked-accounts.controller.ts:45`: Profile link redirect URL and route.
- `apps/api/src/intake/webhooks.controller.ts:79-110`: webhook routes.
- `apps/api/src/providers/plugin-host.module.ts:28-32`, `apps/worker/src/worker.module.ts:42`: plugin config read from the process environment at start, in both processes.
- `packages/core/src/config.ts:82,139-150,237-243`: `PUBLIC_ORIGIN`, `PROVIDER_PLUGINS`, fake-plugin rule.
- `packages/core/src/providers/registry.ts:36-64`: plugin ids `gitlab-code`, `gitlab-board`.
- `.env.example:40-53`, `docs/superpowers/specs/2026-12-04-multi-provider-projects-design.md:240,249,393-395`: variables and plugin ids.
- `apps/web/src/components/ConnectDialog.tsx:129`, `apps/web/src/app/routes/o.$org.settings.connections.tsx:168,172`, `apps/web/src/components/LinkedAccountGroup.tsx:98`, `apps/web/src/screens/Profile.tsx:222`: screen labels.

GitLab documentation and source (read 2026-12-07):

- OAuth applications, menu paths, scopes, fine-grained permissions, trusted: https://docs.gitlab.com/integration/oauth_provider/
- OAuth 2.0 API, redirect URI match, rotating refresh token: https://docs.gitlab.com/api/oauth2/
- Application form (one line per URI, Confidential help text): https://gitlab.com/gitlab-org/gitlab/-/raw/master/app/views/shared/doorkeeper/applications/_form.html.haml
- Applications API (confidential defaults to true): https://docs.gitlab.com/api/user_applications/
- Project webhooks, Secret token, X-Gitlab-Token, Maintainer role: https://docs.gitlab.com/user/project/integrations/webhooks/
- Webhook events, comment events send `Note Hook`: https://docs.gitlab.com/user/project/integrations/webhook_events/
- Webhook local network rule: https://docs.gitlab.com/security/webhooks/
- Personal access tokens, `api` scope covers Git over HTTP: https://docs.gitlab.com/user/profile/personal_access_tokens/
- Project access tokens: https://docs.gitlab.com/user/project/settings/project_access_tokens/
- Group access tokens: https://docs.gitlab.com/user/group/settings/group_access_tokens/
