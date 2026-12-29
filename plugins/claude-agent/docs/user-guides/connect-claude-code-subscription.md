## Before you start

This connects a project to Claude Code with a token from your Claude subscription. Runs use your subscription's usage limits and are billed to your plan (Pro, Max, Ultra, Team or Enterprise), not per token. To pay per use instead, choose the **API key** choice.

The agent credential does not change whose name appears on comments and pull requests. That comes from the project's code and board connections.

## Who can do it

- In Agent Desk: a project Owner or Admin.
- At Anthropic: a person with a Claude Pro, Max, Ultra, Team or Enterprise subscription. The token belongs to that person, and every run of this agent uses it.

## Get the token

1. Install Claude Code on your own machine if you do not have it. See [Set up Claude Code](https://code.claude.com/docs/en/setup).
2. In a terminal, run:

```bash
claude setup-token
```

3. Your browser opens. Sign in with the Claude account that has the subscription, and approve.
4. Copy the token that the terminal prints.

## Enter it in Agent Desk

- **Subscription token**: run `claude setup-token`, approve in the browser, and copy the whole token printed in the terminal. It is shown once and is not saved on your machine. It lasts one year. If the command is not found or `setup-token` is unknown, install or update Claude Code (`claude update`) and run it again. If you lost the token, run the command again.

| Agent Desk field   | Where to find it                                     | Required | Secret |
| ------------------ | ---------------------------------------------------- | -------- | ------ |
| Name               | You choose it                                        | Yes      | No     |
| Account label      | You choose it, for example Work                      | No       | No     |
| Subscription token | Printed by `claude setup-token`                      | Yes      | Yes    |
| API address        | Only for a gateway, from who runs it                 | No       | No     |
| Default model      | Pick it on the form, or leave the first standard one | No       | No     |

The token is secret. After you save it, it is never shown again.

**API address** is optional. Leave it empty for Anthropic's own address. If you fill it in, it must be a public `https` address. Changing it needs the token again.

1. In the project, open **Connections**, add a connector and choose Claude Code.
2. Enter a **Name**, and under **Authentication** choose **Subscription token**.
3. Paste the token, pick a **Default model** and select **Save agent**.

During project setup the form is the **Add your agent** step: pick Claude Code under **Agent**, choose **Subscription token** under **Credential type**, paste the token, pick the **Default model** and select **Continue**. There is no **Name** or **Account label** field there.

## Permissions

The token only allows model requests on your subscription. There are no scopes to choose.

## Triggers and people

The agent has no polling or webhook setting, and no provider users to map. Those belong to the project's code and board connections.

## Check that it works

Agent Desk tests the credential after you save it. The agent shows **Ready**. You can also choose **Test connection** for the agent on **Connections**.

## Expiry, replacing and removing

- The token lasts one year. Before it ends, run `claude setup-token` again, edit the agent, select **Replace** and paste the new token.
- To stop using it, delete the agent on **Connections**. Deleting is refused for the default or only agent, while a spawner names the agent, or while a run still needs it. Runs already in progress keep the credential they started with.

## Common errors

| Problem                                    | Fix                                                                               |
| ------------------------------------------ | --------------------------------------------------------------------------------- |
| `claude` or `setup-token` is not found     | Install or update Claude Code                                                     |
| **Credential rejected**                    | The token is expired or copied only in part. Run the command again and replace it |
| Runs stop because a usage limit is reached | Wait for your plan's limit to reset, or use the **API key** choice                |

## Official docs

- [Claude Code authentication](https://code.claude.com/docs/en/authentication), checked 2026-12-29
- [Set up Claude Code](https://code.claude.com/docs/en/setup), checked 2026-12-29
