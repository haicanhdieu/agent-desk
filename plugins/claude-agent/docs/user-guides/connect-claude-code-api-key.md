## Before you start

This connects a project to Claude Code with an Anthropic API key. Runs are billed per token to your Anthropic organization, and the usage cost shows on each run. To use a Claude subscription instead, choose the **Subscription token** choice.

The agent credential does not change whose name appears on comments and pull requests. That comes from the project's code and board connections.

## Who can do it

- In Agent Desk: a project Owner or Admin.
- At Anthropic: a member of the organization in the Anthropic Console (now also called Claude Console) whose role allows creating API keys. The organization needs billing set up, with credits or invoicing.

## Create the key

1. Open [API keys in the Anthropic Console](https://platform.claude.com/settings/keys) and sign in.
2. Select **Create key**.
3. Enter a name, for example Agent Desk. Pick an expiration and, if asked, the workspace.
4. Copy the key at once.

## Enter it in Agent Desk

- **API key**: in the Anthropic Console, open **Settings**, **API keys**, select **Create key** and copy the whole key. It is shown only once. If you lost it, create a new key. If **Create key** is missing or disabled, ask an organization admin to change your role or to create the key for you.

| Agent Desk field | Where to find it                                     | Required | Secret |
| ---------------- | ---------------------------------------------------- | -------- | ------ |
| Name             | You choose it                                        | Yes      | No     |
| Account label    | You choose it, for example Work                      | No       | No     |
| API key          | Anthropic Console, **API keys**                      | Yes      | Yes    |
| API address      | Only for a gateway, from who runs it                 | No       | No     |
| Default model    | Pick it on the form, or leave the first standard one | No       | No     |

The key is secret. After you save it, it is never shown again.

**API address** is optional. Leave it empty for Anthropic's own address. If you fill it in, it must be a public `https` address. Changing it needs the key again.

1. In the project, open **Connections**, add a connector and choose Claude Code.
2. Enter a **Name**, and under **Authentication** choose **API key**.
3. Paste the key, pick a **Default model** and select **Save agent**.

During project setup the form is the **Add your agent** step: pick Claude Code under **Agent**, choose **API key** under **Credential type**, paste the key, pick the **Default model** and select **Continue**. There is no **Name** or **Account label** field there.

## Permissions

The key needs to call models in its workspace. An Admin API key is a different thing and is not needed.

## Triggers and people

The agent has no polling or webhook setting, and no provider users to map. Those belong to the project's code and board connections.

## Check that it works

Agent Desk tests the credential after you save it. The agent shows **Ready**. You can also choose **Test connection** for the agent on **Connections**.

## Expiry, replacing and removing

- A key stops working at its expiration date, or when it is disabled or deleted in the Console. Create a new one, edit the agent, select **Replace** and paste it.
- To stop using it, delete the agent on **Connections**. Deleting is refused for the default or only agent, while a spawner names the agent, or while a run still needs it. Then delete the key in the Console.

## Common errors

| Problem                           | Fix                                                                          |
| --------------------------------- | ---------------------------------------------------------------------------- |
| **Credential rejected**           | The key is wrong, expired, disabled or copied only in part. Create a new one |
| Runs fail on billing or credits   | Ask an organization admin to add credits or fix billing in the Console       |
| Runs fail on rate or spend limits | Wait, or ask an organization admin to raise the limit                        |

## Official docs

- [Get your Claude API key](https://platform.claude.com/docs/en/get-api-key), checked 2026-12-29
- [Developer API keys](https://platform.claude.com/docs/en/manage-claude/api-keys), checked 2026-12-29
