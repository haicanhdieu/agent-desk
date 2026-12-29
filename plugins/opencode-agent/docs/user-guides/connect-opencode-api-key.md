## Before you start

This connects a project to OpenCode with your own model server: an address and an API key. Whoever runs the endpoint bills you, usually per token, and the usage cost shows on each run. To use a ChatGPT sign-in or OpenAI, Anthropic or OpenRouter keys instead, choose **Credentials file**.

The agent credential does not change whose name appears on comments and pull requests. That comes from the project's code and board connections.

## Who can do it

- In Agent Desk: a project Owner or Admin.
- At the endpoint: its operator, or anyone the operator lets create a key.

## What the endpoint must be

It must be an OpenAI-compatible **chat completions** endpoint on public `https`. `localhost`, private addresses and endpoints that only offer `/v1/responses` do not work.

## Enter it in Agent Desk

Ask the operator of the endpoint for all three values.

- **API endpoint**: the base address from the operator's page or documentation, the part before `/chat/completions`, often ending in `/v1`. Copy all of it. It is not secret and you can look it up again. If you cannot find it, ask the operator.
- **API key**: create it on the operator's key page, or ask the operator for it. Copy the whole key at once, as it may be shown only once. If you lost it, or there is no page for it, ask the operator for a new one.
- **Default model**: the model id the endpoint serves, for example `qwen3-coder`. Take it from the operator's model list, or pick it on the form once the address and key are entered. If it is not listed, choose **Other model…** and type the id. If you do not know it, ask the operator.

| Agent Desk field | Where to find it                | Required | Secret |
| ---------------- | ------------------------------- | -------- | ------ |
| Name             | You choose it                   | Yes      | No     |
| Account label    | You choose it, for example Work | No       | No     |
| API endpoint     | The operator of the endpoint    | Yes      | No     |
| API key          | The operator of the endpoint    | Yes      | Yes    |
| Default model    | The operator's model list       | Yes      | No     |

The key is secret. After you save it, it is never shown again. Changing the address needs the key again.

1. In the project, open **Connections**, add a connector and choose OpenCode.
2. Enter a **Name**, and under **Authentication** choose **API endpoint and key**.
3. Enter the **API endpoint** and the **API key**, pick the **Default model** and select **Save agent**.

During project setup the form is the **Add your agent** step: pick OpenCode under **Agent**, choose **API endpoint and key** under **Credential type**, enter the **API endpoint** and the **API key**, pick the **Default model** and select **Continue**. There is no **Name** or **Account label** field there.

## Permissions

The key must be allowed to list the models and to call them.

## Triggers and people

The agent has no polling or webhook setting, and no provider users to map. Those belong to the project's code and board connections.

## Check that it works

Agent Desk tests the key by listing the models after you save it. The agent shows **Ready**. You can also choose **Test connection** for the agent on **Connections**. Then start a run with this agent.

## Expiry, replacing and removing

- The operator decides when a key stops working. Get a new one, edit the agent, select **Replace** and paste it.
- To stop using it, delete the agent on **Connections**. Deleting is refused for the default or only agent, while a spawner names the agent, or while a run still needs it. Then ask the operator to revoke the key.

## Common errors

| Problem                             | Fix                                                                          |
| ----------------------------------- | ---------------------------------------------------------------------------- |
| **Credential rejected**             | The key is wrong, expired, revoked or copied only in part                    |
| The provider cannot be reached      | Check the address: public `https`, with the right path, and the server is up |
| Models do not load                  | The endpoint does not list models: choose **Other model…** and type the id   |
| Runs fail on the first model call   | The endpoint does not offer chat completions, or does not serve that model   |
| Runs fail on billing or rate limits | Ask the operator to raise the limit or add credits                           |

## Official docs

- [OpenCode v2 providers](https://opencode.ai/v2/docs/providers), checked 2026-12-29
