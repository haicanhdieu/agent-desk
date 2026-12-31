# Connect Jira

Prepare a test Jira site and connect it to a deployed Agent Desk with an Atlassian API token.

**Applies to:** any deployed Agent Desk. Everywhere below, `https://<your-agent-desk-host>` means your own address. It must be exactly the deployment's `PUBLIC_ORIGIN`.

The step-by-step guide for project admins is [Connect Jira](../../plugins/jira-tracker/docs/user-guides/connect-jira.md).

Jira is a **board only**: it has no code host, and a project can pair a Jira board with a repo from another provider. Jira is not a way to sign in to Agent Desk.

There is no Atlassian OAuth app and no `JIRA_CLIENT_ID` or `JIRA_CLIENT_SECRET` setting ([ADR-0105](../adr/0105-provider-plugins-and-connections.md)). The token way needs no deployment setting. To start a run from a Jira comment, an admin maps the commenter's Atlassian account to an Agent Desk user (see "Map provider users").

## 1. What you need first

1. An Atlassian account. Choose **Get it free** on https://www.atlassian.com/software/jira/pricing if you have none.
2. An Agent Desk project admin account, to connect Jira.
3. The operator has added `jira-board` to `PROVIDER_PLUGINS` (for example `github-code,github-board,claude-agent,codex-agent,opencode-agent,gemini-cli-agent,github-copilot-cli-agent,jira-board`) and restarted the api and worker.
4. An Atlassian account for the API token. A dedicated bot account is recommended, but a personal account works: a Jira board always has its own connection (Jira is not a code host), so that person's `/command` and `/reply` comments take the person path once their Jira account is linked to their Agent Desk user.

## 2. Prepare test data

Do this on a throwaway site, not a real company site. Agent Desk will post comments there.

1. **Site.** Sign up for the free Jira Cloud plan. Atlassian asks you to verify your email and choose a site name. The name becomes `<name>.atlassian.net`. Start from **Get it free** on https://www.atlassian.com/software/jira/pricing [docs: same page]. Verify your email when Atlassian asks, then type a site name when asked. After sign-up, check that you can open `https://<name>.atlassian.net`. The Free plan allows up to 10 users [docs: pricing page]. A free developer site is another option: https://www.atlassian.com/ondemand/signup/form?developer=true .
2. **Site must be Atlassian Cloud.** Agent Desk accepts only hosts ending in `.atlassian.net`. [code: `plugins/jira-tracker/src/client.ts` `SITE_HOST` and `parseSite`]
3. **Project.** In Jira, open **Projects** in the top bar and choose **Create project**, pick a template, give it a name and a key such as `QA`. If your Jira shows **Spaces** instead, hover over **Spaces** and select **Create space** [docs: https://support.atlassian.com/jira-software-cloud/docs/create-a-new-project/]. Check: the project opens and shows its key. Agent Desk needs a key of letters, digits and `_`, starting with a letter. [code: `plugins/jira-tracker/src/client.ts` `PROJECT_KEY`]
4. **Test user.** Use the account whose API token you will paste. It must be able to browse the project and add comments. Agent Desk uses that person's rights. A refusal (HTTP 403) or a CAPTCHA lockout shows the connection as unavailable until Jira answers again; only a refused token (401) asks to reconnect. [code: `plugins/jira-tracker/src/client.ts` function `failure`]
5. **API token.** Open https://id.atlassian.com/manage-profile/security/api-tokens , choose **Create API token**, give it a name, pick an expiry (1 to 365 days, default one year), choose **Create**, then **Copy to clipboard**. You cannot see it again. A scoped token also works: give it `read:jira-work`, `read:jira-user` and `write:jira-work` (read issues and people, add comments). Agent Desk finds the site's cloud id itself and calls Jira through `api.atlassian.com`. [docs: https://support.atlassian.com/atlassian-account/docs/manage-api-tokens-for-your-atlassian-account/]
6. Create one issue in the project, for example `QA-1`, to comment on later.

### Connect and check

1. Sign in as a project admin. Open the project, then **Connections**: `https://<your-agent-desk-host>/o/<org-slug>/p/<project-id>/desk/connections`. [code: `connections.service.ts:503`]

   You should see: an **Add connector** button; **Jira** is one of the plugins in the **Add connector** picker it opens. [code: `apps/web/src/screens/ProjectConnections.tsx`]

   If not: `jira-board` is not in `PROVIDER_PLUGINS`, or the api was not restarted.

2. Click **Add connector** and choose **Jira** in the picker. The pane is titled **Connect Jira**. Choose **Use an Atlassian API token**, click **Continue**, then fill **Jira site** (`https://<name>.atlassian.net`), **Account email** and **API token**, and click **Connect**. [code: `ConnectPane.tsx`; `manifest.ts` `jiraManifest`]

   You should see: a Jira connection named after the site host. [code: `connect.ts` `createConnectPart`]

   Connecting saves only the credentials: it creates no webhook and picks no trigger mode. If Jira refuses, nothing is saved and the pane says where to look:
   - An error under **Jira site**: the address is empty, is not Atlassian Cloud (no path, no port) or Atlassian does not know it.
   - An error under **Account email** or **API token**: the field is empty, or Jira refused the email or token (it does not say which one).
   - A message for the whole form, "Jira would not let this account in": the account lacks permission or is locked (HTTP 403 or CAPTCHA). Sign in to Jira once in a browser, then try again.
   - A message that Jira did not answer: try again later; this is not a refused token.

3. On the project's **Sources** page, select **Choose board** (or **Edit** on the Board block), pick this connection as the project's **board**, then **Save board**. You should see the Jira projects of the test site, with open ticket counts. [code: `board.ts` `listBoards`]
4. In the Board block's Edit pane, set the trigger mode to **Polling** and save. Post a comment on `QA-1`. The comment is read on the next poll. Each poll re-reads the last 5 minutes and follows Jira's result pages (up to 10 pages of 50 issues), so a comment is not missed; a comment seen twice starts one run. If Jira rate-limits (HTTP 429, or 503 with a `Retry-After`), polling pauses until the time Jira named, plus a few seconds, and then continues. [code: `board.ts` `pollEvents`; `apps/web/src/screens/Setup1.tsx:89`] Until the commenter is mapped (next section) the comment is recorded and ignored; no run starts.

### Map provider users

A comment starts a run only when its author is mapped to an Agent Desk user.

1. On the project's **Connections** page, open the menu of the Jira connection and choose **Provider users** (needs `connection-user-mapping:read`).
2. Select **Add mapping**, choose the Atlassian user (search the list, or **Enter a login or id**), choose the Agent Desk user, and select **Save**. Listing users needs "Browse users and groups" on the token's account; without it, enter the account id by hand. Bots and app accounts cannot be mapped.
3. Make sure that Agent Desk user may create runs on the project (role with `run:create`).
4. Post a command comment on `QA-1` as that Atlassian account. After the next poll a run starts for the ticket. A comment from an unmapped account starts nothing (`ignored_owner_unlinked`).

### Webhook (optional)

Agent Desk creates no webhook in Jira ([ADR-0106](../adr/0106-ticket-intake-and-triggers.md)). To get comments at once instead of by polling:

1. Open the `...` menu of the Jira connection and choose **Configure webhook** (needs `connection:create`).
2. Copy the **Webhook URL** into a webhook in Jira's settings (the Administer Jira permission is needed), tick only the event shown (**Comment created**), optionally narrow it with the JQL filter shown (`project = <KEY>`), and use the same secret there (type your own, or **Generate** then **Copy**). Select **Save**.
3. The connection is ready and **Webhook** can be picked: on **Sources**, select **Edit** on the Board block. The trigger mode stays **Polling** until you pick Webhook and save.
4. Jira signs each delivery with the secret (`X-Hub-Signature: sha256=...`). A delivery with a wrong or missing signature starts no run.

Connecting Jira again with a new email or token (**Reconnect**) keeps the saved secret and the trigger mode, so the webhook in Jira keeps working. Disconnecting removes the connection even if Jira is unreachable; Agent Desk cannot remove the webhook it never created, so delete it in Jira.

## Troubleshooting

| Symptom                                | Cause and fix                                                                                                                      |
| -------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------- |
| No **Jira** card                       | `jira-board` missing in `PROVIDER_PLUGINS`, or api not restarted                                                                   |
| Connect fails with "not found"         | The site must be like `https://your-team.atlassian.net`, no path, Atlassian Cloud only                                             |
| Connection shows needs reconnect       | Token refused (401). Create a new API token and connect again                                                                      |
| Connection shows unavailable           | Jira answered 403, a CAPTCHA lockout or 503. It returns to working when Jira answers again; for a lockout, sign in to Jira once    |
| Polling paused, "rate limited"         | Jira asked for a wait (429, or 503 with `Retry-After`). Polling resumes by itself after that time                                  |
| Comments are not seen quickly          | Set that side to **Polling** and wait for the next poll, or select **Check now** on its block                                      |
| Webhook is disabled in the Edit pane   | The webhook is not ready: open **Configure webhook** on the connection and save it (see "Webhook (optional)"). Polling still works |
| A Jira comment starts no run           | The commenter's Atlassian account is not mapped (see "Map provider users"), or the mapped user lacks `run:create` on the project   |
| Provider users list is empty or errors | The token's account lacks "Browse users and groups"; enter the account id by hand                                                  |

## Sources

Atlassian docs (fetched 2026-12-07):

- https://developer.atlassian.com/cloud/jira/platform/webhooks/ (admin vs OAuth 2.0 webhooks)
- https://support.atlassian.com/atlassian-account/docs/manage-api-tokens-for-your-atlassian-account/ (API tokens)
- https://www.atlassian.com/ondemand/signup/form?developer=true (developer site sign-up)
- https://www.atlassian.com/software/jira/pricing (free plan, Get it free)
- https://support.atlassian.com/jira-software-cloud/docs/create-a-new-project/ (create project)
