## Use OpenCode without signing in

You can use OpenCode in Agent Desk without signing in anywhere. There is nothing to create at a provider and nothing to paste. Runs use OpenCode's free models at no charge. These models may have usage limits, and the list can change.

To use your own accounts or your own endpoint, select a choice under **Authentication** (**Credentials file** or **API endpoint and key**) to see its guide. In project setup the same choices are under **Credential type**.

The agent does not change whose name appears on comments and pull requests. That comes from the project's code and board connections.

## Who can do it

In Agent Desk: a project Owner or Admin. No account is needed at OpenCode.

## Set it up

1. In the project, open **Connections**, add a connector and choose OpenCode.
2. Enter a **Name** and select nothing under **Authentication**.
3. Pick a **Default model**, or keep OpenCode's own, and select **Save agent**.

During project setup the form is the **Add your agent** step: pick OpenCode under **Agent**, select nothing under **Credential type**, pick the **Default model** if you want one and select **Continue**. There is no **Name** or **Account label** field there.

| Agent Desk field | Where to find it                       | Required | Secret |
| ---------------- | -------------------------------------- | -------- | ------ |
| Name             | You choose it                          | Yes      | No     |
| Account label    | You choose it, for example Work        | No       | No     |
| Default model    | Pick it on the form, or leave it empty | No       | No     |

There are no permissions to grant, no polling or webhook setting and no provider users to map.

## Check that it works

There is no credential to test. Start a run with this agent and see that it begins to work.

## Removing it

Delete the agent on **Connections**. Deleting is refused for the default or only agent, while a spawner names the agent, or while a run still needs it.

## Common errors

| Problem                      | Fix                                                                 |
| ---------------------------- | ------------------------------------------------------------------- |
| A model is no longer offered | Edit the agent and pick another free model, or keep OpenCode's own  |
| Runs stop at a usage limit   | Wait, or switch to **Credentials file** or **API endpoint and key** |

## Official docs

- [OpenCode Zen](https://opencode.ai/docs/zen/), checked 2026-12-29
