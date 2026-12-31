## Before you start

This connects a project to GitHub Copilot CLI with your own model provider: an address, an API key and a model name. That provider bills the use. No GitHub account is needed for the model, and no Copilot plan is used. Runs show token counts, not cost. To use a person's Copilot plan instead, choose **GitHub token**.

The agent credential does not change whose name appears on comments and pull requests. That comes from the project's code and board connections.

These steps are written from GitHub's documents and tested against stand-in provider servers, not checked with a real account.

## Who can do it

- In Agent Desk: a project Owner or Admin.
- At the provider: its operator, or anyone the operator lets create a key.

## What the endpoint must be

It must be an OpenAI-compatible **chat completions** endpoint on public `https`, and the model must support tool calling and streaming. `localhost` and private addresses do not work. The Azure, Anthropic, Google and Responses API provider types are not supported.

## Enter it in Agent Desk

Ask the operator of the endpoint for all three values. All three are required.

- **API endpoint**: the base address from the operator's page or documentation, the part before `/chat/completions`, often ending in `/v1`. It is not secret and you can look it up again.
- **API key**: create it on the operator's key page, or ask the operator for it. Copy the whole key at once, as it may be shown only once. If you lost it, ask for a new one.
- **Default model**: the model name the endpoint serves. Take it from the operator's model list, or pick it on the form once the address and key are entered. If it is not listed, choose **Other model…** and type the name.

| Agent Desk field | Where to find it                | Required | Secret |
| ---------------- | ------------------------------- | -------- | ------ |
| Name             | You choose it                   | Yes      | No     |
| Account label    | You choose it, for example Work | No       | No     |
| API endpoint     | The operator of the endpoint    | Yes      | No     |
| API key          | The operator of the endpoint    | Yes      | Yes    |
| Default model    | The operator's model list       | Yes      | No     |

The key is secret. After you save it, it is never shown again. Changing the address needs the key again.

1. In the project, open **Connections**, add a connector and choose GitHub Copilot CLI.
2. Enter a **Name**, and under **Authentication** choose **API endpoint and key**.
3. Enter the **API endpoint** and the **API key**, pick the **Default model** and select **Save agent**.

During project setup the form is the **Add your agent** step: pick GitHub Copilot CLI under **Agent**, choose **API endpoint and key** under **Credential type**, enter the **API endpoint** and the **API key**, pick the **Default model** and select **Continue**. There is no **Name** or **Account label** field there.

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

| Problem                             | Fix                                                                                                    |
| ----------------------------------- | ------------------------------------------------------------------------------------------------------ |
| A run fails at start                | A project variable has the same name as the credential variable, `COPILOT_PROVIDER_API_KEY`. Remove it |
| **Credential rejected**             | The key is wrong, expired, revoked or copied only in part                                              |
| The provider cannot be reached      | Check the address: public `https`, with the right path, and the server is up                           |
| Models do not load                  | The endpoint does not list models: choose **Other model…** and type the name                           |
| A run needs you but asked nothing   | Check the run's terminal for a refused key, rate limit or model name message                           |
| Runs fail on billing or rate limits | Ask the operator to raise the limit or add credits                                                     |

Agent Desk marks the repository folder as trusted, so the repository's own hooks, skills and MCP servers load in a run. They and the repository's own commands see the run's values too, so connect only repositories you trust with them.

## Official docs

- [Using your own model provider with GitHub Copilot CLI](https://docs.github.com/en/copilot/how-tos/copilot-cli/customize-copilot/add-llm-models), checked 2026-12-31
