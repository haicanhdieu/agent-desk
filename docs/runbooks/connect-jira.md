# Connect Jira

Prepare a test Jira site and connect it to a deployed Agent Desk with an Atlassian API token.

**Applies to:** any deployed Agent Desk. Everywhere below, `https://<your-agent-desk-host>` means your own address. It must be exactly the deployment's `PUBLIC_ORIGIN`.

Jira is a **board only**: it has no code host, and a project can pair a Jira board with a repo from another provider. Jira is not a way to sign in to Agent Desk.

There is no Atlassian OAuth app and no `JIRA_CLIENT_ID` or `JIRA_CLIENT_SECRET` setting ([ADR-0105](../adr/0105-provider-plugins-and-connections.md)). The token way needs no deployment setting. To start a run from a Jira comment, an admin maps the commenter's Atlassian account to an Agent Desk user (see "Map provider users").

## 1. What you need first

1. An Atlassian account. Choose **Get it free** on https://www.atlassian.com/software/jira/pricing if you have none.
2. An Agent Desk project admin account, to connect Jira.
3. The operator has added `jira-board` to `PROVIDER_PLUGINS` (for example `github-code,github-board,jira-board`) and restarted the api and worker.
4. A dedicated Atlassian bot account for the API token (Jira connected through `plugins/jira`): the connected account must be a dedicated bot account, not a person: the plugin treats every comment written by the connected account as the desk's own, so a person's own `/command` and `/reply` comments from that account are ignored.

## 3. Prepare test data

Do this on a throwaway site, not a real company site. Agent Desk will post comments there.

1. **Site.** Sign up for the free Jira Cloud plan. Atlassian asks you to verify your email and choose a site name. The name becomes `<name>.atlassian.net`. Start from **Get it free** on https://www.atlassian.com/software/jira/pricing [docs: same page]. Verify your email when Atlassian asks, then type a site name when asked. After sign-up, check that you can open `https://<name>.atlassian.net`. The Free plan allows up to 10 users [docs: pricing page]. A free developer site is another option: https://www.atlassian.com/ondemand/signup/form?developer=true .
2. **Site must be Atlassian Cloud.** Agent Desk accepts only hosts ending in `.atlassian.net`. [code: `plugins/jira/src/client.ts:8,121`]
3. **Project.** In Jira, open **Projects** in the top bar and choose **Create project**, pick a template, give it a name and a key such as `QA`. If your Jira shows **Spaces** instead, hover over **Spaces** and select **Create space** [docs: https://support.atlassian.com/jira-software-cloud/docs/create-a-new-project/]. Check: the project opens and shows its key. Agent Desk needs a key of letters, digits and `_`, starting with a letter. [code: `plugins/jira/src/client.ts:6`]
4. **Test user.** Use the account whose API token you will paste. It must be able to browse the project and add comments. Agent Desk uses that person's rights; a refusal (HTTP 403) makes the connection ask to reconnect. [code: `plugins/jira/src/client.ts` function `failure`]
5. **API token.** Open https://id.atlassian.com/manage-profile/security/api-tokens , choose **Create API token**, give it a name, pick an expiry (1 to 365 days, default one year), choose **Create**, then **Copy to clipboard**. You cannot see it again. [docs: https://support.atlassian.com/atlassian-account/docs/manage-api-tokens-for-your-atlassian-account/]
6. Create one issue in the project, for example `QA-1`, to comment on later.

### Connect and check

1. Sign in as a project admin. Open the project, then **Connections**: `https://<your-agent-desk-host>/o/<org-slug>/p/<project-id>/desk/connections`. [code: `connections.service.ts:503`]

   You should see: under **Available plugins** a card named **Jira** with **Connect**. [code: `apps/web/src/screens/ProjectConnections.tsx`]

   If not: `jira-board` is not in `PROVIDER_PLUGINS`, or the api was not restarted.

2. Click **Connect** on **Jira**. The dialog is titled **Connect Jira**. Choose **Use an Atlassian API token**, click **Continue**, then fill **Jira site** (`https://<name>.atlassian.net`), **Account email** and **API token**, and click **Connect**. [code: `ConnectDialog.tsx:95,129`; `manifest.ts:12-22`]

   You should see: a Jira connection named after the site host. [code: `connect.ts:56`]

   If you see "Could not connect to Jira": check the site address (Atlassian Cloud only, no path), the email and the token. [code: `connect.ts:47-53`; `ConnectDialog.tsx:122`]

3. Pick this connection as the project's **board**. You should see the Jira projects of the test site, with open ticket counts. [code: `board.ts:53-91`]
4. Set the project's trigger to **Polling**. Post a comment on `QA-1`. The comment is read on the next poll. [code: `board.ts:93-146`; `apps/web/src/screens/Setup1.tsx:89`] Until the commenter is mapped (next section) the comment is recorded and ignored; no run starts.

### Map provider users

A comment starts a run only when its author is mapped to an Agent Desk user.

1. On the project's **Connections** page, open the menu of the Jira connection and choose **Provider users** (needs `connection-user-mapping:read`).
2. Select **Add mapping**, choose the Atlassian user (search the list, or **Enter a login or id**), choose the Agent Desk user, and select **Save**. Listing users needs "Browse users and groups" on the token's account; without it, enter the account id by hand. Bots and app accounts cannot be mapped.
3. Make sure that Agent Desk user may create runs on the project (role with `run:create`).
4. Post a command comment on `QA-1` as that Atlassian account. After the next poll a run starts for the ticket. A comment from an unmapped account starts nothing (`ignored_owner_unlinked`).

### Webhook (optional)

Agent Desk creates no webhook in Jira ([ADR-0106](../adr/0106-ticket-intake-and-triggers.md)). To get comments at once instead of by polling:

1. Open the `...` menu of the Jira connection and choose **Configure webhook** (needs `connection:create`).
2. Copy the **Webhook URL** and the events shown into a webhook in Jira's settings (admin right needed), and use the same secret there (type 16 or more characters, or **Generate** then **Copy**). Select **Save**.
3. The connection is ready and **Webhook** can be picked on the project's board side.

## Troubleshooting

| Symptom                                | Cause and fix                                                                                                                      |
| -------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------- |
| No **Jira** card                       | `jira-board` missing in `PROVIDER_PLUGINS`, or api not restarted                                                                   |
| Connect fails with "not found"         | The site must be like `https://your-team.atlassian.net`, no path, Atlassian Cloud only                                             |
| Connection shows needs reconnect       | Token refused (401/403). Create a new API token and connect again                                                                  |
| Comments are not seen quickly          | Set the project to **Polling** and wait for the next poll                                                                          |
| Webhook is disabled on the project     | The webhook is not ready: open **Configure webhook** on the connection and save it (see "Webhook (optional)"). Polling still works |
| A Jira comment starts no run           | The commenter's Atlassian account is not mapped (see "Map provider users"), or the mapped user lacks `run:create` on the project   |
| Provider users list is empty or errors | The token's account lacks "Browse users and groups"; enter the account id by hand                                                  |

## Sources

Atlassian docs (fetched 2026-12-07):

- https://developer.atlassian.com/cloud/jira/platform/webhooks/ (admin vs OAuth 2.0 webhooks)
- https://support.atlassian.com/atlassian-account/docs/manage-api-tokens-for-your-atlassian-account/ (API tokens)
- https://www.atlassian.com/ondemand/signup/form?developer=true (developer site sign-up)
- https://www.atlassian.com/software/jira/pricing (free plan, Get it free)
- https://support.atlassian.com/jira-software-cloud/docs/create-a-new-project/ (create project)
